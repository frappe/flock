"""Durable Room / live Session lifecycle. Lock order: Room, Session, Grant, Intent.

Operation receipts are historical outcomes. Only get() observes current stop proof.
No roster, request timeout or moderation acceptance is evidence of native stop.
"""
import json
import math
import os
import time
import unicodedata
from datetime import UTC, datetime
import frappe
from frappe.utils import get_datetime
from .operations import ControlError, digest, insert, execute_fast, lock_room, lock_session

MAX_INCARNATION = 2147483647
IDLE_GRACE_SECONDS = 75
UNHELD = """not exists(select 1 from `tabExecution Assignment` a where a.project=s.project and a.session=s.name
        and a.status!='retired' and (a.lease_expires_at is null or a.lease_expires_at>%s))
    and not exists(select 1 from `tabGrant` g where g.session=s.name and g.consumed_at is null and g.expires_at>%s)"""
IDLE_ROOMS = f"""select s.room as room_name,s.project,r.room_id from `tabSession` s join `tabRoom` r on r.name=s.room
    where s.status='active' and (s.idle_since<=%s or (s.idle_since is null and {UNHELD}))
    and s.room>%s order by s.room limit %s"""


def lease_settings():
    def read(name, default):
        raw = os.environ.get(name)
        if raw is None or not raw.strip():
            return default
        try:
            value = float(raw)
        except ValueError:
            raise ValueError(f'{name} must be a positive number') from None
        if not math.isfinite(value) or value <= 0:
            raise ValueError(f'{name} must be a positive number')
        return value
    return read('FLOCK_EXECUTION_LEASE_SECONDS', 60.0), read('FLOCK_EXECUTION_LEASE_SKEW_SECONDS', 5.0)


def room_lock(project, room, create=False):
    from .grants import name
    name(room)
    rid = digest([project, room])
    if create:
        frappe.db.sql("""insert into `tabRoom`
            (name, creation, modified, owner, modified_by, docstatus, idx,
             project, room_id, status, resource_version)
            values (%s, NOW(6), NOW(6), 'Administrator', 'Administrator', 0, 0, %s, %s, 'open', 0)
            on duplicate key update name=name""", (rid, project, room))
    if lock_room(project, room) is None:
        raise ControlError('not_found')
    return rid


def current(project, room):
    row = _current(project, room)
    return row and dict(project=project, room=room, session=row.name, incarnation=row.incarnation, status=row.status)


def _current(project, room):
    """Caller holds Room lock. Adopt legacy incarnation 1 in place, never clone it."""
    rid = digest([project, room])
    rows = frappe.get_all('Session', filters=dict(project=project, room=rid),
                          fields=['name', 'incarnation', 'status', 'e2ee_required'], order_by='incarnation desc', limit_page_length=0)
    if not rows:
        return None
    row = rows[0]
    if row.status not in ('active','ending','ended'): raise ControlError('session_state_unavailable')
    if not 1 <= row.incarnation <= MAX_INCARNATION or any(r.status in ('active','ending') for r in rows[1:]):
        raise ControlError('session_state_unavailable')
    lock_session(row.name)
    if row.status == 'ending' and execution_stopped(project, row.name):
        mark_ended(project, room, row)
    return row


def live_assignments(project, session):
    _, skew = lease_settings()
    assignments = frappe.get_all('Execution Assignment', filters=dict(project=project, session=session, status=['!=', 'retired']),
                                 fields=['node_id', 'lease_expires_at'])
    return [a for a in assignments if not a.lease_expires_at or
            get_datetime(a.lease_expires_at).replace(tzinfo=UTC).timestamp() + skew > time.time()]


def execution_stopped(project, session):
    return not live_assignments(project, session)


def mark_ended(project, room, row):
    frappe.db.set_value('Session', row.name, 'status', 'ended')
    row.status = 'ended'
    from .webhooks import emit
    emit(project, room, 'room_ended', dict(session=row.name, incarnation=row.incarnation))


def _utc(timestamp):
    return datetime.fromtimestamp(timestamp, UTC).replace(tzinfo=None)


def _unheld_params():
    _, skew = lease_settings()
    now = time.time()
    return _utc(now - skew), _utc(now)


def idle_rooms_params():
    return _utc(time.time() - IDLE_GRACE_SECONDS), *_unheld_params()


def keep_open(session):
    """Caller holds the Room and Session locks. Restarts the idle grace."""
    frappe.db.sql('update `tabSession` set idle_since=null where name=%s and idle_since is not null', session)


def close_connections(project, session, statuses=('intended', 'active')):
    from .webhooks import participant
    connections = frappe.get_all('Connection Intent', filters=dict(project=project, session=session,
                                 status=['in', statuses]), fields=['name', 'generation', 'grant', 'status'])
    for c in connections:
        if c.status == 'active': participant(json.loads(frappe.db.get_value('Grant', c.grant, 'claims')), 'participant_left')
        frappe.db.set_value('Connection Intent', c.name, 'status', 'revoked')
    return connections


def _retire(project, room, row):
    from .lobby import finish_waiters
    finish_waiters(project, room, session=row.name)
    close_connections(project, row.name)
    mark_ended(project, room, row)


def sweep_idle(project, room):
    """Caller holds the Room lock. Starts an empty session's idle grace, or ends it once the grace is over."""
    row = _current(project, room)
    if not row or row.status != 'active':
        return
    if not frappe.db.sql(f'select 1 from `tabSession` s where s.name=%s and {UNHELD}', (row.name, *_unheld_params())):
        keep_open(row.name)
        return
    idle_since = frappe.db.get_value('Session', row.name, 'idle_since')
    now = time.time()
    if idle_since is None:
        close_connections(project, row.name, ('active',))
        frappe.db.set_value('Session', row.name, 'idle_since', _utc(now))
    elif get_datetime(idle_since) <= _utc(now - IDLE_GRACE_SECONDS):
        _retire(project, room, row)


def reconnect_grace_elapsed(project, session):
    grants = frappe.get_all('Grant', filters=dict(project=project, session=session),
                            pluck='expires_at', order_by='expires_at desc', limit_page_length=1)
    last_authority = grants[0] if grants else frappe.db.get_value('Session', session, 'creation')
    return get_datetime(last_authority).replace(tzinfo=UTC).timestamp() + 60 <= time.time()


def require_active(project, room, session, *, e2ee_error='e2ee_unsupported'):
    selected = _current(project, room)
    if not selected or selected.name != session or selected.status != 'active':
        raise ControlError('session_ended')
    if selected.e2ee_required:
        raise ControlError(e2ee_error)


def ensure(project, b):
    room = b.get('room')
    encrypted = b.get('e2ee_required', False)
    if type(encrypted) is not bool:
        raise ControlError('invalid_request')
    if encrypted:
        raise ControlError('e2ee_unsupported')
    title = caption_title(b.get('caption_title', ''))
    room_lock(project, room, create=True)

    def apply():
        from .grants import allowed
        allowed(project, room, '')
        selected = current(project, room)
        if selected and selected['status'] == 'ending':
            raise ControlError('session_ending')
        if selected and selected['status'] == 'active':
            policy = caption_policy(selected['session'])
            if 'e2ee_required' in b and policy['e2ee_required']:
                raise ControlError('session_policy_mismatch')
            if title and not policy['caption_title']:
                frappe.db.set_value('Session', selected['session'], 'caption_title', title)
            keep_open(selected['session'])
            return selected
        return create(project, room, selected, title=title)
    return execute_fast(project, b.get('operation_id'), dict(kind='ensure_session', payload=b), apply)


def caption_title(title):
    if (not isinstance(title, str) or len(title) > 160
            or title != unicodedata.normalize('NFKC', title).strip()
            or any(unicodedata.category(ch).startswith('C') for ch in title)
            or '<|' in title or '|>' in title):
        raise ControlError('invalid_request')
    return title


def caption_policy(session):
    row = frappe.db.get_value('Session', session, ['e2ee_required', 'caption_title'], as_dict=True)
    return dict(e2ee_required=bool(row.e2ee_required), caption_title=row.caption_title or '')


def create(project, room, selected=None, *, title=''):
    incarnation = selected['incarnation'] + 1 if selected else 1
    if incarnation > MAX_INCARNATION:
        raise ControlError('session_state_unavailable')
    rid = digest([project, room])
    sid = digest([project, room, incarnation])
    insert('Session', sid, project=project, room=rid, session_id=rid,
           incarnation=incarnation, status='active', resource_version=0, caption_title=title)
    from .webhooks import emit
    emit(project, room, 'room_started', dict(session=sid,incarnation=incarnation))
    return dict(project=project, room=room, session=sid, incarnation=incarnation, status='active')

def get(project, b):
    room = b.get('room')
    retire_idle = b.get('retire_idle', False)
    if type(retire_idle) is not bool:
        raise ControlError('invalid_request')
    room_lock(project, room)
    row = _current(project, room)
    if (row and row.status == 'active' and retire_idle
            and reconnect_grace_elapsed(project, row.name)
            and execution_stopped(project, row.name)):
        _retire(project, room, row)
    return row and dict(project=project, room=room, session=row.name, incarnation=row.incarnation, status=row.status)


def end(project, b):
    room = b.get('room')
    room_lock(project, room)
    def apply():
        selected = current(project, room)
        if not selected or selected['session'] != b.get('session'):
            raise ControlError('scope_mismatch')
        sid = selected['session']
        if selected['status'] == 'active':
            frappe.db.set_value('Session', sid, 'status', 'ending')
        from .lobby import finish_waiters
        finish_waiters(project,room,session=sid)
        connections = close_connections(project, sid)
        assignments, unassigned = {}, []
        for c in connections:
            if c.generation: assignments.setdefault(c.generation, []).append(c.name)
            else: unassigned.append(c.name)
        return dict(**current(project, room), accepted=True, reason='end_session',
                    connections=[c.name for c in connections], assignments=assignments, unassigned=unassigned)
    return execute_fast(project, b.get('operation_id'), dict(kind='end_session', payload=b), apply)


def inspect_grant(b):
    """Trusted placement lookup, never consumption or authority resurrection."""
    import hashlib
    token = b.get('token')
    if not isinstance(token, str) or len(token) > 4096: raise ControlError('invalid_grant')
    raw = frappe.db.get_value('Grant', {'token_hash': hashlib.sha256(token.encode()).hexdigest()}, 'claims')
    if not raw: raise ControlError('invalid_grant')
    claims = json.loads(raw)
    if (claims['project'], claims['room']) != (b.get('project'), b.get('room')): raise ControlError('scope_mismatch')
    room_lock(claims['project'], claims['room'])
    require_active(claims['project'], claims['room'], claims['session'])
    if claims['exp'] <= time.time(): raise ControlError('grant_expired')
    if b.get('session') is None and claims['incarnation'] != 1: raise ControlError('session_required')
    if b.get('session') is not None and (b['session'], b.get('incarnation')) != (claims['session'], claims['incarnation']):
        raise ControlError('scope_mismatch')
    from .endpoints import require_open
    require_open(claims['project'], claims['session'], claims['subject'], claims['endpoint'])
    return dict(session=claims['session'], incarnation=claims['incarnation'], connection=claims['connection'], subject=claims['subject'])
