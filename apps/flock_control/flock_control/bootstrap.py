"""Local issuer only; no Central or Suite dependency."""
import json
import os
import secrets
from pathlib import Path
import frappe
from flock_control.authority.operations import insert
import hashlib

def ensure_site_encryption_key():
    from frappe.config import get_site_config
    from frappe.utils.password import get_encryption_key
    from frappe.utils.synchronization import filelock

    with filelock("flock_site_encryption_key"):
        frappe.local.conf.update(get_site_config())
        get_encryption_key()


def run():
    directory = Path(os.environ['FLOCK_DATA_DIR'])
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = directory / 'credentials.json'
    if os.environ.get('FLOCK_BOOTSTRAP_DEMO', '1') == '0':
        _ensure_fleet_secret(directory)
        frappe.db.commit()
        return
    if not path.exists():
        value = dict(projects=[dict(id=p, secret=secrets.token_hex(32)) for p in ('alpha','beta')])
        path.write_text(json.dumps(value)); path.chmod(0o600)
    value = json.loads(path.read_text())
    for item in value['projects']:
        project = item['id']
        if not frappe.db.exists('Project', project):
            insert('Project', project, resource_version=0, status='active')
        hashed = hashlib.sha256(item['secret'].encode()).hexdigest()
        if not frappe.db.exists('Backend Credential', hashed):
            insert('Backend Credential', hashed, project=project, secret_hash=hashed, status='active')
        backend = directory / f'backend-{project}.json'
        backend.write_text(json.dumps(item)); backend.chmod(0o600)
    path.chmod(0o600)
    _ensure_fleet_secret(directory)
    frappe.db.commit()


def _ensure_fleet_secret(directory):
    fleet = directory / 'fleet-secret'
    if not fleet.exists():
        fleet.write_text(secrets.token_hex(32))
    fleet.chmod(0o600)
