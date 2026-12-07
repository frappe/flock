"""Native temporary browser runtime for the existing experiment VM; no system install.

Run from Flock root. --cleanup removes only this helper's marked runtime.
"""
import argparse
import io
import pathlib
import re
import shutil
import subprocess
import tarfile
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--cleanup', action='store_true')
args = parser.parse_args()
base = pathlib.Path('.dev/suite-crosshost')
base.mkdir(parents=True, exist_ok=True, mode=0o700)
ssh = ['ssh', '-F', '/dev/null', '-i', '/home/t3code/.ssh/runway-experiments-20261010',
       '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', 'root@103.48.90.155']
marker = 'flock-suite-crosshost-native-v1'
if args.cleanup:
    remote = (base / 'remote-path').read_text().strip()
    assert re.fullmatch(r'/tmp/flock-suite-crosshost-[a-f0-9]{12}', remote)
    # Fixed shape plus marker; never scan or remove other remote experiments.
    code = ('import pathlib,shutil;p=pathlib.Path(' + repr(remote) + ');'
            'assert (p/"owner-marker").read_text()==' + repr(marker) + ';shutil.rmtree(p)')
    import shlex
    subprocess.run(ssh + ['python3 -c ' + shlex.quote(code)], check=True)
    (base / 'remote-path').unlink()
    (base / 'runtime.tgz').unlink(missing_ok=True)
    print('Owned remote runtime and local transfer archive removed')
else:
    if (base / 'remote-path').exists():
        raise SystemExit('Existing runtime manifest: inspect/clean it before preparing another')
    remote = '/tmp/flock-suite-crosshost-' + uuid.uuid4().hex[:12]
    chrome_exe = pathlib.Path(subprocess.check_output(
        ['node', '-e', "const {registry}=require('playwright-core/lib/server/registry/index');console.log(registry.findExecutable('chromium-headless-shell').executablePath())"],
        text=True,
    ).strip())
    chrome = chrome_exe.parent
    node = pathlib.Path(shutil.which('node'))
    libraries = {}
    for binary in [chrome_exe, node]:
        output = subprocess.check_output(['ldd', str(binary)], text=True)
        for name, path in re.findall(r'\s+(\S+) => (/\S+)', output):
            if name not in ['libc.so.6', 'libpthread.so.0', 'libdl.so.2', 'librt.so.1']:
                libraries[name] = path
    with tarfile.open(base / 'runtime.tgz', 'w:gz', compresslevel=1, dereference=True) as archive:
        archive.add(chrome, arcname='chrome')
        archive.add(node, arcname='node')
        archive.add('node_modules/playwright-core', arcname='node_modules/playwright-core')
        for name, path in libraries.items():
            archive.add(path, arcname='libs/' + name)
        entry = tarfile.TarInfo('owner-marker')
        entry.size = len(marker)
        archive.addfile(entry, io.BytesIO(marker.encode()))
    with (base / 'runtime.tgz').open('rb') as stream:
        subprocess.run(ssh + ['mkdir -m 700 ' + remote + ' && tar xzf - -C ' + remote], stdin=stream, check=True)
    (base / 'remote-path').write_text(remote)
    print('Prepared marked native runtime on experiment VM')
