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

def _timed_lock(sql, param, attr):
    started = perf_counter()
    try:
        return frappe.db.sql(sql, param)
    finally:
        setattr(frappe.local, attr, getattr(frappe.local, attr, 0.0) + (perf_counter() - started) * 1000)


def lock(project):
    rows = _timed_lock('select resource_version from `tabProject` where name=%s for update', project, 'project_lock_ms')
    if not rows:
        raise ControlError('scope_mismatch')
    return rows[0][0] or 0

def lock_session(session):
    """Per-session serialization for the lease/retirement path (decision 0007).
    Different rooms use different sessions, so unrelated rooms proceed
    concurrently; the same session still serializes takeover correctly.
    Returns the locked row's E2EE policy."""
    rows = _timed_lock('select e2ee_required from `tabSession` where name=%s for update', session, 'room_lock_ms')
    if not rows:
        raise ControlError('scope_mismatch')
    return rows[0][0]

def lock_room(project, room):
    """Per-room serialization for activation/moderation fencing. A ban and an
    activation of the same room are ordered against each other without
    serializing unrelated rooms or the join fast path."""
    rows = _timed_lock('select name from `tabRoom` where name=%s for update', digest([project, room]), 'room_lock_ms')
    return rows[0][0] if rows else None

def _check_operation_id(operation_id):
    if not isinstance(operation_id, str) or not 1 <= len(operation_id) <= 80:
        raise ControlError('invalid_request')

def _replay_or_conflict(rows, request_digest):
    if rows[0].request_digest != request_digest:
        raise ControlError('operation_conflict') from None
    return json.loads(rows[0].result)

class SharedDelivery(dict):
    def __init__(self, owner, payload):
        super().__init__(payload)
        self.owner = owner


def prior_delivery(project, room, session, topic, subject=None, endpoint=None):
    rows = frappe.db.sql("""select name, payload from `tabOutbox`
        where project=%s and session_id=%s and topic=%s and BINARY JSON_VALUE(payload,'$.session') <=> %s
        and BINARY JSON_VALUE(payload,'$.subject') <=> %s and BINARY JSON_VALUE(payload,'$.endpoint') <=> %s
        order by creation desc, name desc limit 1""", (project, session or default_session_id(project, room), topic, session, subject, endpoint), as_dict=True)
    if rows:
        return SharedDelivery(rows[0].name, json.loads(rows[0].payload))


def _store_operation(project, identity, operation_id, request_digest, expected_resource_version, topic, result, *, ignore_links=False):
    insert('Operation', identity, ignore_links=ignore_links, project=project, operation_id=operation_id,
           request_digest=request_digest, expected_resource_version=expected_resource_version,
           status='accepted', result=canonical(result),
           delivery_operation=result.owner if isinstance(result, SharedDelivery) else None)
    if isinstance(result, SharedDelivery):
        return
    _record_delivery(project, identity, topic, result, ignore_links=ignore_links)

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
    _check_operation_id(operation_id)
    identity = digest([project, operation_id])
    request_digest = digest([request, None])
    rows = frappe.db.sql('select request_digest, result from `tabOperation` where name=%s', identity, as_dict=True)
    if rows:
        return _replay_or_conflict(rows, request_digest)
    frappe.db.savepoint('fast_operation')
    try:
        result = apply()
        _store_operation(project, identity, operation_id, request_digest, None, request['kind'], result, ignore_links=ignore_links)
        if fence is not None:
            fence()
    except frappe.DuplicateEntryError:
        frappe.db.rollback(save_point='fast_operation')
        rows = frappe.db.sql('select request_digest, result from `tabOperation` where name=%s', identity, as_dict=True)
        if not rows:
            raise ControlError('operation_conflict') from None
        return _replay_or_conflict(rows, request_digest)
    return result

def _record_delivery(project, identity, topic, result, *, ignore_links=False):
    if requires_delivery(topic):
        session_id = result.get('session') or (default_session_id(project, result['room']) if result.get('room') else None)
        if not session_id:
            raise ValueError('enforcement outbox requires session_id')
        insert('Outbox', identity, ignore_links=ignore_links, project=project, operation=identity,
               topic=topic, session_id=session_id, payload=canonical(result))


def execute(project, operation_id, request, expected_resource_version, apply):
    _check_operation_id(operation_id)
    if expected_resource_version is not None and (type(expected_resource_version) is not int or expected_resource_version < 0):
        raise ControlError('invalid_request')
    version = lock(project)
    identity = digest([project, operation_id])
    request_digest = digest([request, expected_resource_version])
    rows = frappe.db.sql('select request_digest, result from `tabOperation` where name=%s for update', identity, as_dict=True)
    if rows:
        return _replay_or_conflict(rows, request_digest)
    if expected_resource_version is not None and version != expected_resource_version:
        raise ControlError('version_conflict')
    result = apply()
    _store_operation(project, identity, operation_id, request_digest, expected_resource_version, request['kind'], result, ignore_links=True)
    frappe.db.set_value('Project', project, 'resource_version', version + 1)
    return result
