"""Runs Control on a bench that Pilot manages: finds its site, prepares its settings, starts its processes."""
import os
import re
import secrets
import shutil
import subprocess
import sys
from contextlib import suppress
from ipaddress import ip_address
from pathlib import Path

import frappe

ROOT = Path(__file__).resolve().parents[3]
SETTING = re.compile(r'(?:FLOCK|STT|CONTROL)_[A-Z0-9_]+|PRIVATE_IP|SERVER_PORT')


def settings():
    """The connected site's `flock` settings, named as in deploy/control.env.example."""
    saved = frappe.conf.get('flock') or {}
    if not isinstance(saved, dict):
        raise SystemExit('Flock: `flock` in site_config.json must be an object')
    unknown = [name for name in saved if not SETTING.fullmatch(name)]
    if unknown:
        raise SystemExit(f'Flock: unknown settings in site_config.json: {", ".join(sorted(unknown))}')
    return {name: str(value) for name, value in saved.items() if value is not None}


def find_site(sites_path='.'):
    """The one site that has Flock. Pilot starts app processes without naming a site."""
    found = {}
    for config in sorted(Path(sites_path).glob('*/site_config.json')):
        site = config.parent
        try:
            frappe.init(site=site.name, sites_path=str(sites_path), force=True)
            frappe.connect()
            if 'flock_control' in frappe.get_installed_apps():
                found[site.resolve()] = site.resolve().name
        except Exception as error:
            print(f'Flock: skipped {site.name}: {type(error).__name__}', file=sys.stderr, flush=True)
        finally:
            frappe.destroy()
    if len(found) != 1:
        raise SystemExit(f'Flock: expected one site with flock_control, found {len(found)}')
    return next(iter(found.values()))


def _write_private(path, value):
    temporary = path.with_name(f'.{path.name}-{secrets.token_hex(8)}')
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        stream.write(value)
    os.replace(temporary, path)


def _use_local_speech(values):
    if values.get('FLOCK_LOCAL_SPEECH') != '1':
        return False
    if values.get('STT_URL'):
        raise SystemExit('Flock: set either FLOCK_LOCAL_SPEECH or STT_URL, not both')
    values.update(STT_URL='http://127.0.0.1:8090', STT_BATCH_MODEL='parakeet')
    return True


def prepare(site):
    """Connect to the site and put its settings in the environment, creating missing secrets."""
    from frappe.utils.synchronization import filelock

    os.umask(0o077)
    frappe.init(site=site, sites_path='.', force=True)
    frappe.connect()
    data = Path(frappe.get_site_path('private', 'flock')).resolve()
    values = {
        'FLOCK_CONTROL_SITE': site, 'FLOCK_DATA_DIR': str(data), 'FLOCK_PROFILE': 'public', 'FLOCK_MEDIA_NODES': '1',
        'FLOCK_WEBHOOK_BLOCK_PRIVATE': '1', 'FLOCK_CONTROL_REUSE_SESSION': '1', 'FLOCK_GATEWAY_MODE': 'api',
        'FLOCK_BOOTSTRAP_DEMO': '0', 'NODE_ENV': 'production', 'CONTROL_PORT': '8020', **settings(),
    }
    values['CONTROL_URL'] = values['FLOCK_TRANSCRIPTION_CONTROL'] = f'http://127.0.0.1:{values["CONTROL_PORT"]}'
    key = values.pop('STT_API_KEY', '')
    local = _use_local_speech(values)
    values.pop('FLOCK_CENTRAL_TOKEN', None)
    data = Path(values['FLOCK_DATA_DIR'])
    with filelock('flock_prepare'):
        workers = data / 'processing-workers'
        for directory in (data, workers, data / 'recordings'):
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        for path in (data / 'fleet-secret', workers / 'transcription', workers / 'recording'):
            if not path.exists():
                _write_private(path, secrets.token_hex(32))
        if key:
            _write_private(data / 'stt-key', key)
        elif local:
            if not (data / 'stt-key').exists():
                _write_private(data / 'stt-key', secrets.token_hex(32))
        else:
            (data / 'stt-key').unlink(missing_ok=True)
    values.setdefault('STT_API_KEY_FILE', str(data / 'stt-key'))
    values['FLOCK_TRANSCRIPTION_KEY_FILE'] = str(workers / 'transcription')
    os.environ.update(values)
    return data


def _internal():
    from flock_control.gunicorn_conf import is_private

    port = os.environ['CONTROL_PORT']
    binds = [f'127.0.0.1:{port}']
    address = os.environ.get('PRIVATE_IP')
    if address:
        if not is_private(address) or ip_address(address).is_loopback:
            raise SystemExit(f'Flock: PRIVATE_IP must be a private address other machines can reach, not {address}')
        binds.append(f'[{address}]:{port}' if ':' in address else f'{address}:{port}')
    else:
        print('Flock: PRIVATE_IP is not set, so Media Nodes on other machines cannot reach Control', file=sys.stderr, flush=True)
    return [sys.executable, '-m', 'gunicorn', '--config', str(Path(__file__).with_name('gunicorn_conf.py')),
            '--workers', os.environ.get('CONTROL_WORKERS', '4'), '--max-requests', '10000', '--max-requests-jitter', '1000',
            '--timeout', '30', '--graceful-timeout', '15', '--keep-alive', '5',
            *(part for bind in binds for part in ('--bind', bind)), 'flock_control.api:application']


def _node():
    return shutil.which('node') or sys.exit('Flock: node is not on PATH')


def _yield_to_control():
    """Pilot has no limits per process, so recording gets a lower priority and is killed first when memory runs out."""
    os.nice(5)
    with suppress(OSError):
        Path('/proc/self/oom_score_adj').write_text('900')


def _recorder(data):
    _yield_to_control()
    os.environ.update(
        PLAYWRIGHT_BROWSERS_PATH=str(data / 'browser'), PLAYWRIGHT_HOST_PLATFORM_OVERRIDE='ubuntu24.04-x64',
        FLOCK_RECORDING_ASSETS=str(data / 'recording-renderer'))
    for name in ('ffmpeg', 'ffprobe'):
        os.environ.setdefault(f'{name.upper()}_PATH', shutil.which(name) or sys.exit(f'Flock: recording needs {name}'))
    subprocess.run([_node(), 'node_modules/@playwright/test/cli.js', 'install', '--only-shell', 'chromium'],
                   cwd=ROOT, check=True)
    subprocess.run(['node_modules/.bin/esbuild', 'workers/recording/renderer.ts', '--bundle', '--format=iife',
                    '--log-level=warning', f'--outfile={data}/recording-renderer/renderer.js'], cwd=ROOT, check=True)
    return [_node(), 'node_modules/tsx/dist/cli.mjs', 'workers/recording/worker.ts']


def _speech(data):
    _yield_to_control()
    subprocess.run([sys.executable, 'scripts/install-speech-model.py', str(data / 'speech-model')], cwd=ROOT, check=True)
    os.environ['SPEECH_MODEL_DIR'] = str(data / 'speech-model')
    return [_node(), 'packages/live-speech/dist/local.js']


def run(name):
    """Replace this process with one of Control's processes. One that is turned off exits cleanly, so it stays off."""
    data = prepare(find_site())
    frappe.destroy()
    if name == 'transcription' and not os.environ.get('STT_URL'):
        print('Flock: transcription is off; set STT_URL to turn it on')
        return
    if name == 'speech' and os.environ.get('FLOCK_LOCAL_SPEECH') != '1':
        print('Flock: local speech recognition is off; set FLOCK_LOCAL_SPEECH to 1 to turn it on')
        return
    if name == 'recorder' and os.environ.get('FLOCK_RECORDING') != '1':
        print('Flock: recording is off; set FLOCK_RECORDING to 1 to turn it on')
        return
    if name == 'internal':
        argv = _internal()
    else:
        argv = {
            'gateway': lambda: [_node(), 'packages/server/dist/index.js'],
            'transcription': lambda: [sys.executable, 'workers/transcription/worker.py'],
            'recorder': lambda: _recorder(data),
            'speech': lambda: _speech(data),
        }[name]()
        os.chdir(ROOT)
    os.execv(argv[0], argv)
