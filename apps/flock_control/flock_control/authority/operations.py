"""Transaction boundary. Callers commit only after this returns; exceptions roll back.
Project row lock serializes commands, including first-use operation identities.
"""
import hashlib
import json
from time import perf_counter
import frappe

from .delivery import requires_delivery

class ControlError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__("Grant does not authorize this project/room" if code == "scope_mismatch" else code)

def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)

def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()

def default_session_id(project, room):
    return digest([project, room, 1])

def is_retryable_db_error(error):
    if isinstance(error, (frappe.QueryDeadlockError, frappe.QueryTimeoutError)):
        return True
    args = getattr(error, 'args', ())
    return bool(args and args[0] in (1020, 1205, 1213))

def insert(kind, name, *, ignore_links=False, **fields):
    return frappe.get_doc(dict(doctype=kind, name=name, **fields)).insert(ignore_permissions=True, ignore_links=ignore_links)

def lock(project):
    started = perf_counter()
    try:
        rows = frappe.db.sql('select resource_version from `tabProject` where name=%s for update', project)
    finally:
        frappe.local.project_lock_ms = getattr(frappe.local, 'project_lock_ms', 0.0) + (perf_counter() - started) * 1000
    if not rows:
        raise ControlError('scope_mismatch')
    return rows[0][0] or 0

def lock_session(session):
    """Per-session serialization for the lease/retirement path (decision 0007).
    Different rooms use different sessions, so unrelated rooms proceed
    concurrently; the same session still serializes takeover correctly.
    Returns the locked row's E2EE policy."""
    started = perf_counter()
    try:
        rows = frappe.db.sql('select e2ee_required from `tabSession` where name=%s for update', session)
    finally:
        frappe.local.room_lock_ms = getattr(frappe.local, 'room_lock_ms', 0.0) + (perf_counter() - started) * 1000
    if not rows:
        raise ControlError('scope_mismatch')
    return rows[0][0]

def lock_room(project, room):
    """Per-room serialization for activation/moderation fencing. A ban and an
    activation of the same room are ordered against each other without
    serializing unrelated rooms or the join fast path."""
    started = perf_counter()
    try:
        rows = frappe.db.sql('select name from `tabRoom` where name=%s for update', digest([project, room]))
    finally:
        frappe.local.room_lock_ms = getattr(frappe.local, 'room_lock_ms', 0.0) + (perf_counter() - started) * 1000
    return rows[0][0] if rows else None

def execute_fast(project, operation_id, request, apply, fence=None, *, ignore_links=False):
    """Join fast path: no project-wide serialization and no resource_version
    bump. Correctness rests on narrower mechanisms instead:
    - operation identity rides the Operation primary key; a same-identity
      insert race rolls back to a savepoint and returns the winner's result
      (or operation_conflict on digest mismatch). InnoDB holds the loser on
      the unique index until the winner commits, so the re-read is stable.
    - grant single-use rides the Grant row lock taken by the caller.
    - ban/activation fencing rides the Room row lock in activate/moderate.
    Callers needing expected_resource_version fencing must use execute().
    A fence callback runs after the idempotency rows are inserted but before
    commit, so a fencing lock covers only the final recheck — not the whole
    transaction — while a rejection still rolls everything back."""
    if not isinstance(operation_id, str) or not 1 <= len(operation_id) <= 80:
        raise ControlError('invalid_request')
    identity = digest([project, operation_id])
    request_digest = digest([request, None])
    rows = frappe.db.sql('select request_digest, result from `tabOperation` where name=%s', identity, as_dict=True)
    if rows:
        if rows[0].request_digest != request_digest:
            raise ControlError('operation_conflict')
        return json.loads(rows[0].result)
    frappe.db.savepoint('fast_operation')
    try:
        result = apply()
        insert('Operation', identity, ignore_links=ignore_links, project=project, operation_id=operation_id,
               operation_kind=request['kind'], request_digest=request_digest, expected_resource_version=None,
               status='accepted', result=canonical(result))
        _record_delivery(project, identity, request['kind'], result, ignore_links=ignore_links)
        if fence is not None:
            fence()
    except frappe.DuplicateEntryError:
        frappe.db.rollback(save_point='fast_operation')
        rows = frappe.db.sql('select request_digest, result from `tabOperation` where name=%s', identity, as_dict=True)
        if not rows:
            raise ControlError('operation_conflict') from None
        if rows[0].request_digest != request_digest:
            raise ControlError('operation_conflict') from None
        return json.loads(rows[0].result)
    return result

def _record_delivery(project, identity, topic, result, *, ignore_links=False):
    if requires_delivery(topic):
        session_id = result.get('session') or (default_session_id(project, result['room']) if result.get('room') else None)
        if not session_id:
            raise ValueError('enforcement outbox requires session_id')
        insert('Outbox', identity, ignore_links=ignore_links, project=project, operation=identity,
               topic=topic, session_id=session_id, payload=canonical(result))


def execute(project, operation_id, request, expected_resource_version, apply):
    if not isinstance(operation_id, str) or not 1 <= len(operation_id) <= 80:
        raise ControlError('invalid_request')
    if expected_resource_version is not None and (type(expected_resource_version) is not int or expected_resource_version < 0):
        raise ControlError('invalid_request')
    version = lock(project)
    identity = digest([project, operation_id])
    request_digest = digest([request, expected_resource_version])
    rows = frappe.db.sql('select request_digest, result from `tabOperation` where name=%s for update', identity, as_dict=True)
    existing = rows[0] if rows else None
    if existing:
        if existing.request_digest != request_digest:
            raise ControlError('operation_conflict')
        return json.loads(existing.result)
    if expected_resource_version is not None and version != expected_resource_version:
        raise ControlError('version_conflict')
    result = apply()
    insert('Operation', identity, ignore_links=True, project=project, operation_id=operation_id,
           operation_kind=request['kind'], request_digest=request_digest, expected_resource_version=expected_resource_version,
           status='accepted', result=canonical(result))
    _record_delivery(project, identity, request['kind'], result, ignore_links=True)
    frappe.db.set_value('Project', project, 'resource_version', version + 1)
    return result
