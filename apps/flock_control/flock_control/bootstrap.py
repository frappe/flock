"""Local issuer only; no Central or Suite dependency."""
import errno
import hashlib
import json
import os
import secrets
import stat
from pathlib import Path
import frappe
from flock_control.authority.operations import insert

def ensure_site_encryption_key():
    from frappe.config import get_site_config
    from frappe.utils.password import get_encryption_key
    from frappe.utils.synchronization import filelock

    with filelock("flock_site_encryption_key"):
        frappe.local.conf.update(get_site_config())
        get_encryption_key()


def _write_private(path: Path, text: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(errno.EINVAL, 'Refusing non-regular file', str(path))
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            fd = -1
            handle.write(text)
    finally:
        if fd >= 0:
            os.close(fd)


def _read_private(path: Path) -> str:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(errno.EINVAL, 'Refusing non-regular file', str(path))
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'r', encoding='utf-8') as handle:
            fd = -1
            return handle.read()
    finally:
        if fd >= 0:
            os.close(fd)


def _ensure_private_file(path: Path, generator) -> None:
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    except FileExistsError:
        _read_private(path)
        return
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            fd = -1
            handle.write(generator())
    finally:
        if fd >= 0:
            os.close(fd)


def run():
    directory = Path(os.environ['FLOCK_DATA_DIR'])
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = directory / 'credentials.json'
    if os.environ.get('FLOCK_BOOTSTRAP_DEMO', '1') == '0':
        _ensure_fleet_secret(directory)
        frappe.db.commit()
        return
    _ensure_private_file(
        path,
        lambda: json.dumps(dict(projects=[dict(id=p, secret=secrets.token_hex(32)) for p in ('alpha', 'beta')])),
    )
    value = json.loads(_read_private(path))
    for item in value['projects']:
        project = item['id']
        if not frappe.db.exists('Project', project):
            insert('Project', project, resource_version=0, status='active')
        hashed = hashlib.sha256(item['secret'].encode()).hexdigest()
        if not frappe.db.exists('Backend Credential', hashed):
            insert('Backend Credential', hashed, project=project, secret_hash=hashed, status='active')
        backend = directory / f'backend-{project}.json'
        _write_private(backend, json.dumps(item))
    _ensure_fleet_secret(directory)
    frappe.db.commit()


def _ensure_fleet_secret(directory):
    fleet = directory / 'fleet-secret'
    _ensure_private_file(fleet, lambda: secrets.token_hex(32))
