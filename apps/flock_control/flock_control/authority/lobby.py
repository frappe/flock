"""Room-serialized admission policy. Waiting never creates a Connection Intent."""
from datetime import UTC
import hashlib
import json
import time
import uuid
from contextlib import suppress
import frappe
from frappe.utils import get_datetime
from . import sessions, endpoints
from .operations import ControlError, digest, execute_fast, insert

ROLES = ('host', 'cohost', 'member', 'guest')
WAITING_EXPIRY_GRACE_SECONDS = 3600

def load(project, room):
    sessions.room_lock(project, room)
    row = frappe.db.get_value('Room', digest([project, room]), ['status', 'admission'], as_dict=True)
    if not row or row.status != 'open': raise ControlError('room_ended')
    state = json.loads(row.admission or '{}')
    state.setdefault('roles', {})
    state.setdefault('entries', {})
    state.setdefault('meeting_type', 'open')
    state.setdefault('approved', [])
    state.setdefault('denied', [])
    return state

def _prune_entries(project, room, state):
    entries = state.get('entries')
    if not entries:
        return
    rid = digest([project, room])
    Session = frappe.qb.DocType('Session')
    rows = (
        frappe.qb.from_(Session)
        .select(Session.name, Session.status)
        .where((Session.project == project) & (Session.room == rid))
        .orderby(Session.incarnation, order=frappe.qb.desc)
        .limit(1)
        .run(as_dict=True)
    )
    active_session = rows[0].name if rows and rows[0].status == 'active' else None
    now = time.time()
    for key, entry in list(entries.items()):
        entry_session = entry['session']
        status_val = entry['status']
        expires = entry['expires']
        if active_session and entry_session != active_session:
            del entries[key]
        elif status_val == 'left' and expires <= now:
            del entries[key]
        elif status_val == 'waiting' and expires + WAITING_EXPIRY_GRACE_SECONDS < now:
            del entries[key]


def save(project, room, state):
    _prune_entries(project, room, state)
    has_waiting = 1 if any(e.get('status') == 'waiting' for e in state.get('entries', {}).values()) else 0
    frappe.db.set_value('Room', digest([project, room]), dict(admission=json.dumps(state), has_waiting=has_waiting))

def _evaluate_admission(state, subject, assigned_role, current_entry, connection=None):
    if subject in state['denied'] or (current_entry and current_entry['status'] == 'denied'):
        return 'denied'
    if assigned_role in ('host', 'cohost') or state['meeting_type'] == 'open' or subject in state['approved']:
        return 'admitted'
    if current_entry and current_entry['status'] == 'admitted':
        return 'admitted'
    if connection and current_entry and current_entry['connection'] == connection and current_entry['expires'] > time.time():
        return current_entry['status']
    return 'waiting'

def bind(project, room, subject, b, session=None, endpoint=None):
    state = load(project, room)
    role = b.get('role', 'member')
    if role not in ROLES: raise ControlError('invalid_role')
    assigned = state['roles'].get(subject, role)
    dirty = False
    if 'meeting_type' in b:
        if assigned != 'host' or b['meeting_type'] not in ('open', 'restricted'): raise ControlError('action_denied')
        if state['meeting_type'] != b['meeting_type']: state['meeting_type'] = b['meeting_type']; dirty = True
    if role=='host' and any(r=='host' for s,r in state['roles'].items() if s!=subject): raise ControlError('action_denied')
    if subject not in state['roles']: state['roles'][subject] = role; dirty = True
    if b.get('approved') is True and assigned=='member' and subject not in state['approved']: state['approved'].append(subject); dirty = True
    if dirty: save(project, room, state)
    if session is not None and endpoint is not None:
        current = state['entries'].get(digest([session, subject, endpoint]))
        admitted = _evaluate_admission(state, subject, assigned, current) == 'admitted'
        return assigned, admitted
    return assigned

def role(claims, state):
    return state['roles'].get(claims['subject'], claims.get('role', 'member'))

def entry_key(claims):
    return digest([claims['session'], claims['subject'], claims['endpoint']])

def status(claims, state):
    from .grants import allowed
    allowed(claims['project'], claims['room'], claims['subject'])
    endpoints.require_open(claims['project'], claims['session'], claims['subject'], claims['endpoint'])
    sessions.require_active(claims['project'], claims['room'], claims['session'])
    current = state['entries'].get(entry_key(claims))
    decision = _evaluate_admission(state, claims['subject'], role(claims, state), current, claims.get('connection'))
    if decision == 'denied': raise ControlError('lobby_denied')
    return decision

def require_admitted(claims, state=None):
    if state is None: state = load(claims['project'], claims['room'])
    if status(claims, state) != 'admitted': raise ControlError('lobby_waiting')
    current_role = role(claims, state)
    claims['role'] = current_role
    actions = claims.get('actions')
    if isinstance(actions, list):
        if current_role not in ('host', 'cohost'):
            actions = [a for a in actions if a not in ('manage_data', 'capture_video', 'capture_transcription')]
        if current_role == 'guest':
            actions = [a for a in actions if a != 'moderate_hands']
        claims['actions'] = actions

def enter(b):
    sessions.inspect_grant(b)
    token_hash = hashlib.sha256(b['token'].encode()).hexdigest()
    grant = frappe.db.get_value('Grant', {'token_hash': token_hash}, ['claims', 'consumed_at'], as_dict=True)
    if grant.consumed_at: raise ControlError('grant_replayed')
    claims = json.loads(grant.claims)
    state = load(claims['project'], claims['room'])
    selected = status(claims, state)
    key = entry_key(claims)
    if selected == 'waiting':
        existing = state['entries'].get(key)
        if not existing or existing['connection'] != claims['connection'] or existing['expires'] <= time.time():
            if existing and existing['status']=='waiting':
                from .webhooks import participant
                participant(dict(existing,project=claims['project'],room=claims['room']),'lobby_left')
            state['entries'][key] = dict(id=key, revision=uuid.uuid4().hex, presence=uuid.uuid4().hex, connection=claims['connection'],
                session=claims['session'], subject=claims['subject'], endpoint=claims['endpoint'],
                name=claims.get('display_name', claims['subject']), role=role(claims,state), status='waiting', expires=claims['exp'])
            save(claims['project'], claims['room'], state)
            from .webhooks import participant
            participant(dict(claims,presence=state['entries'][key]['presence']),'lobby_waiting')
    return dict(status=selected, role=role(claims,state), session=claims['session'], expires_at=claims['exp'])

def actor(b):
    cid = b.get('connection')
    intent = frappe.db.get_value('Connection Intent', cid, ['grant','status','expires_at'], as_dict=True)
    if not intent or intent.status != 'active' or get_datetime(intent.expires_at).replace(tzinfo=UTC).timestamp() <= time.time(): raise ControlError('authority_expired')
    claims = json.loads(frappe.db.get_value('Grant', intent.grant, 'claims'))
    state = load(claims['project'], claims['room'])
    require_admitted(claims, state=state)
    return claims, state

def notify(claims, topic, operation_id, subject=None):
    """Tell the gateway running the Session, whichever gateway took the request.
    Call only when the operation first runs: a replay after retention must stay silent."""
    project, operation = claims['project'], digest([claims['project'], operation_id])
    insert('Outbox', digest([operation, 'notice']), ignore_links=True, project=project, operation=operation, topic=topic,
        session_id=claims['session'], payload=json.dumps(dict(reason=topic, project=project, room=claims['room'],
            session=claims['session'], subject=subject, assignments={})))


def snapshot(b):
    claims, state = actor(b)
    if role(claims,state) not in ('host','cohost'): raise ControlError('action_denied')
    def visible(e):
        try:
            from .grants import allowed
            allowed(claims['project'],claims['room'],e['subject'])
            endpoints.require_open(claims['project'],claims['session'],e['subject'],e['endpoint'])
            return True
        except ControlError: return False
    return dict(role=role(claims,state), waiting=[e for e in state['entries'].values()
        if e['session']==claims['session'] and e['status']=='waiting' and e['expires']>time.time() and visible(e)])

def decide(b):
    claims, state = actor(b)
    if role(claims,state) not in ('host','cohost'): raise ControlError('action_denied')
    if b.get('decision') not in ('admit','deny'): raise ControlError('invalid_request')
    entries = b.get('entries')
    if not isinstance(entries,list) or not 1 <= len(entries) <= 100: raise ControlError('invalid_request')
    outcome = 'admitted' if b['decision'] == 'admit' else 'denied'
    decision = digest([claims['connection'], outcome, entries])
    def fence():
        for target in entries:
            current=state['entries'].get(target.get('id'))
            if current:
                from .grants import allowed
                allowed(claims['project'],claims['room'],current['subject'])
            if not current or current['revision']!=target.get('revision') or current['status']!='waiting' or current['session']!=claims['session'] or current['expires']<=time.time(): raise ControlError('stale_lobby')
            endpoints.require_open(claims['project'],claims['session'],current['subject'],current['endpoint'])
    def apply():
        if all((current := state['entries'].get(target.get('id'))) and current.get('decision') == decision
               and current['session'] == claims['session'] and current['status'] == outcome for target in entries):
            return dict(accepted=True)
        fence()
        for target in entries:
            current=state['entries'][target['id']]
            current['status'] = outcome
            current['decision'] = decision
            current['revision']=uuid.uuid4().hex
            from .webhooks import participant
            participant(dict(current,project=claims['project'],room=claims['room']),'lobby_admitted' if b['decision']=='admit' else 'lobby_denied')
            if b['decision']=='admit' and current['role']!='guest' and current['subject'] not in state['approved']: state['approved'].append(current['subject'])
            if b['decision']=='deny' and current['role']!='guest' and current['subject'] not in state['denied']: state['denied'].append(current['subject'])
        save(claims['project'],claims['room'],state)
        notify(claims, 'lobby_changed', b['operation_id'])
        return dict(accepted=True)
    return execute_fast(claims['project'], b['operation_id'], dict(kind='lobby_decision',payload=b), apply)

def set_role(b):
    claims, state = actor(b)
    target, selected = b.get('subject'), b.get('role')
    if role(claims,state)!='host' or selected not in ('member','cohost') or state['roles'].get(target) not in ('member','cohost'): raise ControlError('action_denied')
    if not frappe.db.exists('Connection Intent',dict(project=claims['project'],session=claims['session'],subject=target,status='active')): raise ControlError('not_found')
    def apply():
        if state['roles'][target] == selected: return dict(subject=target, role=selected)
        state['roles'][target]=selected
        save(claims['project'],claims['room'],state)
        notify(claims, 'role_changed', b['operation_id'], target)
        return dict(subject=target,role=selected)
    result = execute_fast(claims['project'],b['operation_id'],dict(kind='set_role',payload=b),apply)
    return dict(result, current=state['roles'][target])

def approve(b):
    claims, state = actor(b)
    target = b.get('subject')
    if role(claims,state) not in ('host','cohost') or state['roles'].get(target) != 'member':
        raise ControlError('action_denied')
    from .grants import allowed
    allowed(claims['project'], claims['room'], target)
    if target in state['denied']: raise ControlError('lobby_denied')
    def apply():
        if target in state['approved']: return dict(subject=target, approved=True)
        state['approved'].append(target)
        save(claims['project'], claims['room'], state)
        notify(claims, 'lobby_changed', b['operation_id'])
        return dict(subject=target, approved=True)
    return execute_fast(claims['project'],b['operation_id'],dict(kind='approve_member',payload=b),apply)


def leave(b):
    sessions.inspect_grant(b)
    raw=frappe.db.get_value('Grant',{'token_hash':hashlib.sha256(b['token'].encode()).hexdigest()},'claims')
    claims=json.loads(raw)
    state=load(claims['project'],claims['room'])
    current=state['entries'].get(entry_key(claims))
    if current and current['connection']==claims['connection'] and current['status']=='waiting':
        from .webhooks import participant
        participant(dict(current,project=claims['project'],room=claims['room']),'lobby_left')
        del state['entries'][entry_key(claims)]
        save(claims['project'],claims['room'],state)
    return dict(left=True)

def moderate(b):
    from . import enforcement
    claims, state = actor(b)
    if role(claims,state) not in ('host','cohost') or state['roles'].get(b.get('subject')) in ('host','cohost'): raise ControlError('action_denied')
    if b.get('kind') not in ('remove_participant','ban_subject'): raise ControlError('invalid_request')
    replayed = frappe.db.exists('Operation', digest([claims['project'], b['operation_id']]))
    result = enforcement.moderate(claims['project'],dict(kind=b['kind'],room=claims['room'],session=claims['session'],subject=b['subject'],operation_id=b['operation_id']))
    if not replayed:
        with suppress(frappe.DuplicateEntryError): notify(claims, 'lobby_changed', b['operation_id'])
    return result


def policy(project, b):
    state = load(project, b['room'])
    sessions.require_active(project, b['room'], b['session'])
    return dict(roles=state['roles'], approved=state['approved'], denied=state['denied'],
        entries=[e for e in state['entries'].values() if e['session']==b['session']])


def manage(project, b):
    actor = b.get('actor')
    session = b.get('session')
    if not isinstance(actor, str) or not actor or not isinstance(session, str) or not session:
        raise ControlError('invalid_request')
    load(project, b['room'])
    sessions.require_active(project, b['room'], session)
    connection = frappe.db.get_value('Connection Intent', dict(project=project,
        session=session, subject=actor, status='active'), 'name')
    if not connection: raise ControlError('action_denied')
    command = dict(b, connection=connection)
    action = b.get('action')
    handler = {'snapshot':snapshot,'decide':decide,'role':set_role,'moderate':moderate,'approve':approve}.get(action)
    if handler: return dict(handler(command), project=project)
    raise ControlError('invalid_request')


def finish_waiters(project,room,subject=None,session=None,expired=False,endpoint=None):
    """Caller holds Room. Remove a waiting presence once, even after lost sockets."""
    row=frappe.db.sql('select admission, has_waiting from `tabRoom` where name=%s for update',digest([project,room]),as_dict=True)[0]
    state=json.loads(row.admission or '{}')
    entries=state.get('entries',{})
    changed = False
    for _key, entry in list(entries.items()):
        if entry['status']!='waiting': continue
        if subject is not None and entry['subject']!=subject: continue
        if session is not None and entry['session']!=session: continue
        if endpoint is not None and entry['endpoint']!=endpoint: continue
        if expired and entry['expires']>time.time(): continue
        from .webhooks import participant
        participant(dict(entry,project=project,room=room),'lobby_left')
        entry['status']='left'
        changed = True
    if changed or (row.get('has_waiting') and not any(e.get('status')=='waiting' for e in entries.values())): save(project,room,state)
