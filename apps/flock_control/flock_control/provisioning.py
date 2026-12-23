"""Operator CLI and the provisioner-authenticated control route only. Owns its
transaction; never expose through Frappe whitelist.

Commit hash/receipt before publishing config. Lost/ambiguous output requires an
explicit compare-and-rotate operation, never automatic secret regeneration.
"""
import fcntl
import hashlib
import hmac
import json
import os
import re
import secrets
import stat
import uuid
from contextlib import contextmanager
from pathlib import Path

import frappe
from frappe.utils import now_datetime
from flock_control.authority import limits as project_limits
from flock_control.authority.operations import ControlError, digest, insert, lock


def _identity(site_uuid, environment):
    if not isinstance(site_uuid, str) or len(site_uuid) != 36:
        raise ControlError('invalid_site_uuid')
    try:
        if str(uuid.UUID(site_uuid)) != site_uuid or uuid.UUID(site_uuid).version != 4:
            raise ValueError()
    except ValueError:
        raise ControlError('invalid_site_uuid') from None
    if not isinstance(environment, str) or not re.fullmatch(r'[a-z][a-z0-9-]{0,47}', environment):
        raise ControlError('invalid_environment')
    return digest([site_uuid, environment])


_LIVE_STATUSES = ('active', 'suspended')


@contextmanager
def _serialized(identity, timeout=10):
    key = 'jb-site:' + identity[:56]
    if frappe.db.sql('select get_lock(%s, %s)', (key, timeout))[0][0] != 1:
        raise ControlError('provisioning_busy')
    try:
        frappe.db.rollback()
        yield
    except BaseException:
        frappe.db.rollback()
        raise
    finally:
        frappe.db.sql('select release_lock(%s)', key)


def describe(site_uuid, environment):
    """Public metadata only; local query, no credential or file read capability."""
    identity = _identity(site_uuid, environment)
    row = frappe.db.get_value('Site Project', identity,
        ['project', 'site_uuid', 'environment', 'hostname', 'label', 'credential_hash'], as_dict=True)
    if not row:
        raise ControlError('mapping_not_found')
    return dict(row, status=frappe.db.get_value('Project', row.project, 'status'),
                limits=project_limits.get_limits(row.project))


@contextmanager
def _directory(path):
    if not isinstance(path, str) or len(path) > 2048 or not path.startswith('/'):
        raise ControlError('unsafe_output_directory')
    parts = path.split('/')[1:]
    if not parts or any(not part or part in ('.', '..') for part in parts):
        raise ControlError('unsafe_output_directory')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts:
            try:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            except FileNotFoundError:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd); fd = child
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ControlError('unsafe_output_directory')
        yield fd
    finally:
        os.close(fd)


def _publish(fd, temporary, filename):
    os.link(temporary, filename, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
    os.fsync(fd)


@contextmanager
def _file_output(output_dir, output_name):
    with _directory(output_dir) as fd:
        try:
            os.stat(output_name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ControlError('output_exists')
        temporary = '.pending-' + secrets.token_hex(16)
        def stage(config):
            out = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
            os.fchmod(out, 0o600)
            with os.fdopen(out, 'w') as stream:
                json.dump(config, stream)
                stream.flush(); os.fsync(stream.fileno())
        def publish():
            _publish(fd, temporary, output_name)
            return dict(output_file=output_dir + '/' + output_name)
        try:
            yield stage, publish
        finally:
            try:
                os.unlink(temporary, dir_fd=fd)
            except FileNotFoundError:
                pass


@contextmanager
def _response_output():
    staged = {}
    yield staged.update, lambda: dict(credential=dict(staged))


def provision(site_uuid, environment, operation_id, output_dir, output_name='backend.json',
              hostname='', label='', identity_confirmed=False, rotate=False, expected_credential=None):
    """Bootstrap or explicit immediate rotation. Returns no secret. Owns commit.

    Caller must attest identity provenance for first create/rotation. A clone must
    receive a fresh site UUID or environment *before* invoking this function.
    """
    if not isinstance(output_name, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}', output_name):
        raise ControlError('unsafe_output_name')
    return _provision(site_uuid, environment, operation_id, hostname, label, identity_confirmed, rotate,
                      expected_credential, lambda: _file_output(output_dir, output_name))


def issue(site_uuid, environment, operation_id, hostname='', label='', identity_confirmed=False,
          rotate=False, expected_credential=None):
    """Bootstrap or rotation for the provisioning API. Returns a new secret once. Owns commit."""
    return _provision(site_uuid, environment, operation_id, hostname, label, identity_confirmed, rotate,
                      expected_credential, _response_output, lock_timeout=API_LOCK_TIMEOUT)


def _provision(site_uuid, environment, operation_id, hostname, label, identity_confirmed, rotate,
               expected_credential, output, lock_timeout=10):
    identity = _identity(site_uuid, environment)
    if not isinstance(operation_id, str) or not re.fullmatch(r'[a-z0-9_-]{1,80}', operation_id):
        raise ControlError('invalid_operation')
    if not isinstance(hostname, str) or (hostname and not re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?', hostname)):
        raise ControlError('invalid_hostname')
    if not isinstance(label, str) or len(label) > 120 or any(ord(c) < 32 or ord(c) == 127 for c in label):
        raise ControlError('invalid_label')
    if type(rotate) is not bool or type(identity_confirmed) is not bool:
        raise ControlError('invalid_request')
    if rotate and (not isinstance(expected_credential, str) or not re.fullmatch('[0-9a-f]{64}', expected_credential)):
        raise ControlError('expected_credential_required')
    request_digest = digest([identity, rotate, expected_credential])
    receipt = digest([identity, operation_id])
    with _serialized(identity, lock_timeout):
        row = frappe.db.get_value('Site Project', identity, ['project', 'credential_hash'], as_dict=True)
        if row:
            lock(row.project)
            if frappe.db.sql('select status from `tabProject` where name=%s for update', row.project)[0][0] not in _LIVE_STATUSES:
                raise ControlError('project_inactive')
        prior = frappe.db.get_value('Provisioning Receipt', receipt, ['request_digest', 'credential_hash'], as_dict=True)
        if prior and prior.request_digest != request_digest:
            raise ControlError('operation_conflict')
        if prior or (row and not rotate):
            credential = prior.credential_hash if prior else row.credential_hash
            if frappe.db.get_value('Backend Credential', credential, 'status') != 'active':
                raise ControlError('credential_inactive')
            if not prior:
                insert('Provisioning Receipt', receipt, mapping=identity, project=row.project,
                       operation_id=operation_id, request_digest=request_digest, credential_hash=credential)
            frappe.db.set_value('Site Project', identity, dict(hostname=hostname, label=label))
            frappe.db.commit()
            return dict(project=row.project, credential_hash=credential, output_state='not_replayed')
        if not identity_confirmed:
            raise ControlError('identity_confirmation_required')
        if rotate and (not row or row.credential_hash != expected_credential):
            raise ControlError('credential_conflict')
        with output() as (stage, publish):
            project = row.project if row else 'p-' + uuid.uuid4().hex
            secret = secrets.token_hex(32)
            hashed = hashlib.sha256(secret.encode()).hexdigest()
            stage(dict(id=project, secret=secret))
            if not row:
                insert('Project', project, status='active', resource_version=0)
                insert('Site Project', identity, site_uuid=site_uuid, environment=environment,
                       project=project, hostname=hostname, label=label, credential_hash=hashed)
            else:
                frappe.db.sql("update `tabBackend Credential` set status='revoked', revoked_at=%s where project=%s and status in ('active','rotating')", (now_datetime(), project))
                frappe.db.set_value('Site Project', identity, dict(credential_hash=hashed, hostname=hostname, label=label))
            insert('Backend Credential', hashed, project=project, secret_hash=hashed, status='active')
            insert('Provisioning Receipt', receipt, mapping=identity, project=project,
                   operation_id=operation_id, request_digest=request_digest, credential_hash=hashed)
            frappe.db.commit()
            return dict(project=project, credential_hash=hashed, output_state='created', **publish())


def revoke(site_uuid, environment, lock_timeout=10):
    """Terminal credential revocation. Mapping/project retained; rotate explicitly to recover."""
    identity = _identity(site_uuid, environment)
    with _serialized(identity, lock_timeout):
        row = describe(site_uuid, environment)
        lock(row['project'])
        frappe.db.sql("update `tabBackend Credential` set status='revoked', revoked_at=%s where project=%s and status in ('active','rotating')", (now_datetime(), row['project']))
        frappe.db.commit()
        return dict(project=row['project'], status='credentials_revoked')


_TRANSITIONS = dict(suspend='suspended', resume='active', archive='archived')


def set_status(site_uuid, environment, action, lock_timeout=10):
    """Suspend or resume a site's project, or archive it for good. Repeating an action is a no-op.

    A suspended project's backend credential still authenticates, so its calls are refused with
    ``project_suspended`` instead of looking like a bad key. Archiving also revokes its credentials.
    """
    identity = _identity(site_uuid, environment)
    target = _TRANSITIONS[action]
    with _serialized(identity, lock_timeout):
        row = describe(site_uuid, environment)
        lock(row['project'])
        current = frappe.db.sql('select status from `tabProject` where name=%s for update', row['project'])[0][0]
        if current == 'archived' and target != 'archived':
            raise ControlError('project_archived')
        if current not in (*_LIVE_STATUSES, 'archived'):
            raise ControlError('project_inactive')
        if current != target:
            frappe.db.set_value('Project', row['project'], 'status', target)
        if target == 'archived':
            frappe.db.sql("update `tabBackend Credential` set status='revoked', revoked_at=%s where project=%s and status in ('active','rotating')", (now_datetime(), row['project']))
        frappe.db.commit()
        return dict(project=row['project'], status=target)


def set_limits(site_uuid, environment, limits, lock_timeout=10):
    """Update per-project admission and budget limits for a site's project."""
    cleaned = project_limits.validate_limits(limits)
    identity = _identity(site_uuid, environment)
    with _serialized(identity, lock_timeout):
        row = describe(site_uuid, environment)
        lock(row['project'])
        current = frappe.db.sql('select status from `tabProject` where name=%s for update', row['project'])[0][0]
        if current not in _LIVE_STATUSES:
            raise ControlError('project_inactive')
        frappe.db.set_value('Project', row['project'], cleaned)
        frappe.db.commit()
        return dict(project=row['project'], limits=project_limits.get_limits(row['project']))


PROVISIONER_PREFIX = 'flpv_'
API_LOCK_TIMEOUT = 3
_SITE_FIELDS = {'site_uuid', 'environment'}
_ISSUE_FIELDS = _SITE_FIELDS | {'operation_id', 'hostname', 'label', 'identity_confirmed'}
_API_FIELDS = dict(bootstrap=_ISSUE_FIELDS, rotate=_ISSUE_FIELDS | {'expected_credential'},
                   describe=_SITE_FIELDS, revoke=_SITE_FIELDS, suspend=_SITE_FIELDS, resume=_SITE_FIELDS,
                   archive=_SITE_FIELDS, limits=_SITE_FIELDS | {'limits'}, ping=set())
_PROVISIONER = r'[a-z][a-z0-9-]{0,47}'


def authenticate(authorization):
    """Provisioner identity from FLOCK_DATA_DIR/provisioners.json ({identity: sha256 of token})."""
    try:
        saved = json.loads(Path(os.environ['FLOCK_DATA_DIR'], 'provisioners.json').read_text())
    except FileNotFoundError:
        raise ControlError('invalid_provisioner_credentials') from None
    scheme, _, token = (authorization if isinstance(authorization, str) else '').partition(' ')
    if scheme != 'Bearer' or not token.startswith(PROVISIONER_PREFIX):
        raise ControlError('invalid_provisioner_credentials')
    fleet = Path(os.environ['FLOCK_DATA_DIR'], 'fleet-secret').read_text().strip()
    if hmac.compare_digest(token.encode(), fleet.encode()):
        raise ControlError('invalid_provisioner_credentials')
    hashed = hashlib.sha256(token.encode()).hexdigest().encode()
    for identity, value in saved.items():
        if identity and isinstance(value, str) and hmac.compare_digest(hashed, value.encode()):
            return identity
    raise ControlError('invalid_provisioner_credentials')


def dispatch(action, b):
    provisioner = authenticate(b.get('provisioner_authorization'))
    request = b.get('request')
    if action not in _API_FIELDS or not isinstance(request, dict) or set(request) - _API_FIELDS[action]:
        raise ControlError('invalid_request')
    if action == 'ping':
        return dict(provisioner=provisioner)
    identity = dict(site_uuid=request.get('site_uuid'), environment=request.get('environment'))
    if action in _TRANSITIONS:
        return set_status(**identity, action=action, lock_timeout=API_LOCK_TIMEOUT)
    if action == 'describe':
        return describe(**identity)
    if action == 'limits':
        return set_limits(**identity, limits=request.get('limits'), lock_timeout=API_LOCK_TIMEOUT)
    if action == 'revoke':
        return revoke(**identity, lock_timeout=API_LOCK_TIMEOUT)
    return issue(**identity, operation_id=request.get('operation_id'), hostname=request.get('hostname', ''),
                 label=request.get('label', ''), identity_confirmed=request.get('identity_confirmed', False),
                 rotate=action == 'rotate', expected_credential=request.get('expected_credential'))


def _store_provisioners(change):
    directory = Path(os.environ['FLOCK_DATA_DIR'])
    path = directory / 'provisioners.json'
    guard = os.open(directory / '.provisioners.lock', os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(guard, fcntl.LOCK_EX)
        try:
            saved = json.loads(path.read_text())
        except FileNotFoundError:
            saved = {}
        change(saved)
        temporary = directory / ('.provisioners-' + secrets.token_hex(8))
        out = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(out, 'w') as stream:
                json.dump(saved, stream)
                stream.flush(); os.fsync(stream.fileno())
            os.replace(temporary, path)
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
    finally:
        os.close(guard)


def issue_provisioner(identity, output_dir, output_name):
    """Create or replace a provisioner token. Only its hash is kept; the token goes to a private file."""
    if not isinstance(identity, str) or not re.fullmatch(_PROVISIONER, identity):
        raise ControlError('invalid_provisioner')
    if not isinstance(output_name, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}', output_name):
        raise ControlError('unsafe_output_name')
    token = PROVISIONER_PREFIX + secrets.token_hex(32)
    with _file_output(output_dir, output_name) as (stage, publish):
        stage(dict(identity=identity, token=token))
        _store_provisioners(lambda saved: saved.__setitem__(identity, hashlib.sha256(token.encode()).hexdigest()))
        return dict(provisioner=identity, output_state='created', **publish())


def revoke_provisioner(identity):
    if not isinstance(identity, str) or not re.fullmatch(_PROVISIONER, identity):
        raise ControlError('invalid_provisioner')
    _store_provisioners(lambda saved: saved.pop(identity, None))
    return dict(provisioner=identity, status='revoked')


def main():
    """Standalone bench-local CLI; suppress framework exceptions/tracebacks."""
    import argparse
    parser = argparse.ArgumentParser(description='Local site/environment project provisioning (no secret stdout)')
    parser.add_argument('action', choices=['bootstrap', 'rotate', 'describe', 'revoke', 'provisioner-issue', 'provisioner-revoke'])
    parser.add_argument('--site-uuid')
    parser.add_argument('--environment')
    parser.add_argument('--provisioner')
    parser.add_argument('--control-site', default=os.environ.get('FLOCK_CONTROL_SITE', 'control.localhost'))
    parser.add_argument('--operation-id')
    parser.add_argument('--output-dir')
    parser.add_argument('--output-name', default='backend.json')
    parser.add_argument('--hostname', default='')
    parser.add_argument('--label', default='')
    parser.add_argument('--identity-confirmed', action='store_true')
    parser.add_argument('--expected-credential')
    args = parser.parse_args()
    if args.action.startswith('provisioner-'):
        try:
            if args.action == 'provisioner-issue':
                result = issue_provisioner(args.provisioner, args.output_dir, args.output_name)
            else:
                result = revoke_provisioner(args.provisioner)
            print(json.dumps(result))
        except Exception as error:
            print(json.dumps(dict(code=error.code if isinstance(error, ControlError) else 'provisioning_failed')))
            raise SystemExit(1) from None
        return
    if not args.site_uuid or not args.environment:
        parser.error('--site-uuid and --environment are required')
    try:
        frappe.init(site=args.control_site, sites_path=os.getcwd())
        frappe.connect()
        identity = dict(site_uuid=args.site_uuid, environment=args.environment)
        if args.action == 'describe':
            result = describe(**identity)
        elif args.action == 'revoke':
            result = revoke(**identity)
        else:
            result = provision(**identity, operation_id=args.operation_id, output_dir=args.output_dir,
                output_name=args.output_name, hostname=args.hostname, label=args.label,
                identity_confirmed=args.identity_confirmed, rotate=args.action == 'rotate',
                expected_credential=args.expected_credential)
        print(json.dumps(result))
    except Exception as error:
        print(json.dumps(dict(code=error.code if isinstance(error, ControlError) else 'provisioning_failed',
                             recovery='describe mapping; inspect private output; explicitly rotate if output lost')))
        raise SystemExit(1) from None
    finally:
        frappe.destroy()


if __name__ == '__main__':
    main()
