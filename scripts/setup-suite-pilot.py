"""Create only the owned local Suite pilot. Never enroll an existing site.

Uses the installed control-bench Python and already-qualified isolated source.
Passwords/backend keys stay in ignored private files; stdout contains no secrets.
"""
import hashlib
import json
import os
import pathlib
import secrets
import shutil
import subprocess
import sys
import uuid
from pilot_assets import ensure_framework_assets

ROOT = pathlib.Path(__file__).resolve().parents[1]
BASE = ROOT / '.dev/suite-pilot'
SITE = 'suite-flock-pilot.localhost'

def main():
    os.umask(0o077)
    BASE.mkdir(exist_ok=True, mode=0o700)
    if (BASE / 'state.json').exists():
        ensure_framework_assets(BASE)
        print('Local pilot already initialized; existing accounts/configuration preserved')
        return
    source = ROOT / '.dev/suite-adapter/full-source'
    expected = json.loads((ROOT / 'tests/fixtures/suite-adapter/suite-internal-adapter-baseline.json').read_text())['result_sha256']
    expected.update(json.loads((ROOT / 'tests/fixtures/suite-adapter/suite-everyday-adapter-baseline.json').read_text())['result_sha256'])
    for name, digest in expected.items():
        if hashlib.sha256((source / name).read_bytes()).hexdigest() != digest:
            raise SystemExit('Unqualified isolated source: ' + name)
    snapshot = BASE / 'source'
    if not snapshot.exists():
        snapshot.mkdir()
        shutil.copytree(source / 'suite', snapshot / 'suite',
                        ignore=shutil.ignore_patterns('node_modules', '__pycache__', '.git', '.dev'))
        shutil.copyfile(source / 'pyproject.toml', snapshot / 'pyproject.toml')
    bench = BASE / 'bench'
    for directory in ('apps', 'sites', 'logs', 'config'):
        (bench / directory).mkdir(parents=True, exist_ok=True)
    for name, target in [('apps/frappe', ROOT / '.dev/control-bench/apps/frappe'),
                         ('apps/suite', snapshot), ('env', ROOT / '.dev/control-bench/env')]:
        path = bench / name
        if not path.exists(): path.symlink_to(target, target_is_directory=True)
    (bench / 'sites/apps.txt').write_text('frappe\nsuite\n')
    (bench / 'sites/common_site_config.json').write_text(json.dumps(dict(
        redis_cache='redis://127.0.0.1:13320', redis_queue='redis://127.0.0.1:13320', developer_mode=1)))
    env = dict(os.environ, PYTHONPATH=':'.join(map(str, [snapshot, ROOT / '.dev/suite-adapter/python-deps', ROOT / '.dev/control-bench/apps/frappe'])))
    python = str(ROOT / '.dev/control-bench/env/bin/python')
    if not (bench / 'sites' / SITE / 'site_config.json').exists():
        command = [python, '-m', 'frappe.utils.bench_helper', 'frappe', 'new-site', SITE,
                   '--db-host', '127.0.0.1', '--db-port', '3320', '--db-root-username', 'root',
                   '--db-root-password', (ROOT / '.dev/control-bench/root-password').read_text().strip(),
                   '--admin-password', secrets.token_urlsafe(32), '--install-app', 'suite']
        with (BASE / 'new-site.log').open('w') as log:
            result=subprocess.run(command, cwd=bench / 'sites', env=env, stdout=log, stderr=subprocess.STDOUT)
            if result.returncode: raise RuntimeError('New local pilot site install failed; inspect private log')
    identity_file = BASE / 'site-identity'
    if not identity_file.exists(): identity_file.write_text(str(uuid.uuid4()))
    identity = identity_file.read_text().strip()
    private = BASE / 'private'; private.mkdir(exist_ok=True, mode=0o700)
    if not (private / 'backend.json').exists():
        with (BASE / 'provisioning-receipt.json').open('w') as log:
            subprocess.run([str(ROOT / 'scripts/control-bench.sh'), 'provision', 'bootstrap',
                '--site-uuid', identity, '--environment', 'local-pilot', '--identity-confirmed',
                '--operation-id', 'initial', '--hostname', SITE, '--label', 'Local Suite pilot',
                '--output-dir', str(private), '--output-name', 'backend.json'],
                cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, check=True)
    project = json.loads((private / 'backend.json').read_text())['id']
    users = ['flock-host@example.invalid', 'flock-member@example.invalid']
    accounts = {user: secrets.token_urlsafe(24) for user in users}
    payload = dict(site_uuid=identity, users=users, accounts=accounts, project=project)
    (private / 'setup-input.json').write_text(json.dumps(payload))
    code = '''
import json,pathlib,frappe
from frappe.utils.password import update_password
base=pathlib.Path(BASE);site=SITE
data=json.loads((base/'private/setup-input.json').read_text())
frappe.init(site=site,sites_path='.');frappe.connect();frappe.set_user('Administrator')
for i,user in enumerate(data['users']):
    if not frappe.db.exists('User',user):
        frappe.get_doc(dict(doctype='User',email=user,first_name=['Pilot Host','Pilot Member'][i],enabled=1,send_welcome_email=0,roles=[dict(role='Suite User')])).insert()
    update_password(user,data['accounts'][user])
config=dict(enabled=True,site_uuid=data['site_uuid'],environment='local-pilot',users=data['users'],backend='local-pilot',project=data['project'],api_url='http://127.0.0.1:18083',signaling_url='ws://127.0.0.1:18083/signal',credential_file=str(base/'private/backend.json'))
file=pathlib.Path(site)/'site_config.json';existing=json.loads(file.read_text());existing['meet_internal_sdk']=config;existing['host_name']='http://127.0.0.1:18082';file.write_text(json.dumps(existing));frappe.conf.meet_internal_sdk=config
from suite.meet.internal_sdk import create_room
room=create_room('Flock local pilot');frappe.set_user(data['users'][0]);doc=frappe.get_doc('Meet Room',room);doc.add_user_to_table('members',data['users'][1],save=True)
frappe.db.set_single_value('Suite Settings','is_onboarded',1);frappe.db.commit();frappe.destroy()
(base/'pending-state.json').write_text(json.dumps(dict(site=site,room=room,url='http://127.0.0.1:18082/meet/internal-sdk/'+room)))
'''
    with (BASE / 'configure.log').open('w') as log:
        subprocess.run([python, '-c', 'BASE=' + repr(str(BASE)) + ';SITE=' + repr(SITE) + '\n' + code],
                       cwd=bench / 'sites', env=env, stdout=log, stderr=subprocess.STDOUT, check=True)
    state = json.loads((BASE / 'pending-state.json').read_text())
    (private / 'accounts.json').write_text(json.dumps(dict(url=state['url'], accounts=accounts), indent=2))
    (private / 'setup-input.json').unlink()
    data = BASE / 'data'; data.mkdir(exist_ok=True, mode=0o700)
    (data / 'fleet-secret').symlink_to(ROOT / '.dev/data/fleet-secret')
    assets = bench / 'sites/assets'; assets.mkdir(exist_ok=True)
    (assets / 'suite').symlink_to(snapshot / 'suite/public', target_is_directory=True)
    ensure_framework_assets(BASE)
    wsgi = "import frappe.app\nfrappe.app._sites_path=" + repr(str(bench / 'sites')) + "\napp=frappe.app.application_with_statics()\ndef application(environ,start_response):\n    environ['HTTP_X_FRAPPE_SITE_NAME']=" + repr(SITE) + "\n    return app(environ,start_response)\n"
    (bench / 'pilot_wsgi.py').write_text(wsgi)
    (BASE / 'pending-state.json').replace(BASE / 'state.json')
    print('Dedicated local Suite pilot initialized; private accounts file created')

if __name__ == '__main__': main()
