"""Local operator only. Owns its transaction; never expose through Frappe whitelist.

Commit hash/receipt before publishing config. Lost/ambiguous output requires an
explicit compare-and-rotate operation, never automatic secret regeneration.
"""
import hashlib
import json
import os
import re
import secrets
import stat
import uuid
from contextlib import contextmanager

import frappe
from frappe.utils import now_datetime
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


@contextmanager
def _serialized(identity):
    key = 'jb-site:' + identity[:56]
    if frappe.db.sql('select get_lock(%s, 10)', key)[0][0] != 1:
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
    return dict(row, status=frappe.db.get_value('Project', row.project, 'status'))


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


def provision(site_uuid, environment, operation_id, output_dir, output_name='backend.json',
              hostname='', label='', identity_confirmed=False, rotate=False, expected_credential=None):
    """Bootstrap or explicit immediate rotation. Returns no secret. Owns commit.

    Caller must attest identity provenance for first create/rotation. A clone must
    receive a fresh site UUID or environment *before* invoking this function.
    """
    identity = _identity(site_uuid, environment)
    if not isinstance(operation_id, str) or not re.fullmatch(r'[a-z0-9_-]{1,80}', operation_id):
        raise ControlError('invalid_operation')
    if not isinstance(output_name, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}', output_name):
        raise ControlError('unsafe_output_name')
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
    with _serialized(identity):
        row = frappe.db.get_value('Site Project', identity, ['project', 'credential_hash'], as_dict=True)
        if row:
            lock(row.project)
            if frappe.db.sql('select status from `tabProject` where name=%s for update', row.project)[0][0] != 'active':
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
        with _directory(output_dir) as fd:
            try:
                os.stat(output_name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise ControlError('output_exists')
            project = row.project if row else 'p-' + uuid.uuid4().hex
            secret = secrets.token_hex(32)
            hashed = hashlib.sha256(secret.encode()).hexdigest()
            temporary = '.pending-' + secrets.token_hex(16)
            try:
                out = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
                os.fchmod(out, 0o600)
                with os.fdopen(out, 'w') as stream:
                    json.dump(dict(id=project, secret=secret), stream)
                    stream.flush(); os.fsync(stream.fileno())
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
                _publish(fd, temporary, output_name)
            finally:
                try:
                    os.unlink(temporary, dir_fd=fd)
                except FileNotFoundError:
                    pass
            return dict(project=project, credential_hash=hashed, output_state='created', output_file=output_dir+'/'+output_name)


def revoke(site_uuid, environment):
    """Terminal credential revocation. Mapping/project retained; rotate explicitly to recover."""
    identity = _identity(site_uuid, environment)
    with _serialized(identity):
        row = describe(site_uuid, environment)
        lock(row['project'])
        frappe.db.sql("update `tabBackend Credential` set status='revoked', revoked_at=%s where project=%s and status in ('active','rotating')", (now_datetime(), row['project']))
        frappe.db.commit()
        return dict(project=row['project'], status='credentials_revoked')


def main():
    """Standalone bench-local CLI; suppress framework exceptions/tracebacks."""
    import argparse
    parser = argparse.ArgumentParser(description='Local site/environment project provisioning (no secret stdout)')
    parser.add_argument('action', choices=['bootstrap', 'rotate', 'describe', 'revoke'])
    parser.add_argument('--site-uuid', required=True)
    parser.add_argument('--environment', required=True)
    parser.add_argument('--control-site', default='control.localhost')
    parser.add_argument('--operation-id')
    parser.add_argument('--output-dir')
    parser.add_argument('--output-name', default='backend.json')
    parser.add_argument('--hostname', default='')
    parser.add_argument('--label', default='')
    parser.add_argument('--identity-confirmed', action='store_true')
    parser.add_argument('--expected-credential')
    args = parser.parse_args()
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
