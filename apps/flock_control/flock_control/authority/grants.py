from datetime import datetime, UTC
import hashlib
import json
import re
import secrets
import time
import uuid
import frappe
from frappe.utils import get_datetime
from frappe.utils.password import decrypt, encrypt
from flock_control.authority import sessions, endpoints, limits, nodes
from flock_control.authority.operations import ControlError, digest, insert, execute, execute_fast, lock, lock_room, lock_session


def name(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-zA-Z0-9_-]{1,80}', value):
        raise ControlError('invalid_request')
    return value

def backend(header):
    secret = (header or '').removeprefix('Bearer ')
    rows = frappe.db.sql('SELECT c.project, c.status, p.status AS project_status FROM `tabBackend Credential` c LEFT JOIN `tabProject` p ON p.name = c.project WHERE c.name = %s', hashlib.sha256(secret.encode()).hexdigest(), as_dict=True)
    row = rows[0] if rows else None
    if not row or row.status not in ('active', 'rotating'): raise ControlError('invalid_credentials')
    if row.project_status == 'suspended': raise ControlError('project_suspended')
    if row.project_status != 'active': raise ControlError('invalid_credentials')
    return row.project

def allowed(project, room, subject):
    row = frappe.db.get_value('Room', digest([project, room]), ['status', 'banned_subjects'], as_dict=True)
    if row:
        if row.status != 'open': raise ControlError('room_ended')
        if subject in json.loads(row.banned_subjects or '[]'): raise ControlError('subject_banned')

def issue(project, b):
    encrypted = b.get('e2ee_required', False)
    if type(encrypted) is not bool:
        raise ControlError('invalid_request')
    if encrypted:
        raise ControlError('e2ee_unsupported')
    room, subject = name(b.get('room')), name(b.get('subject'))
    endpoint = name(b.get('endpoint', subject))
    if b.get('project', project) != project:
        raise ControlError('scope_mismatch')
    if 'incarnation' in b and (type(b['incarnation']) is not int or not 1 <= b['incarnation'] <= sessions.MAX_INCARNATION):
        raise ControlError('invalid_request')
    ttl = b.get('ttl', 300)
    if type(ttl) is not int or not 1 <= ttl <= 300:
        raise ControlError('invalid_request')
    actions = b.get('actions', ['publish_audio','publish_video','publish_screen','subscribe'])
    if not isinstance(actions, list) or not all(a in ['publish_audio','publish_video','publish_screen','subscribe','moderate_hands','read_data','send_data','manage_data','use_captions','capture_video','capture_transcription'] for a in actions):
        raise ControlError('invalid_actions')
    def apply():
        allowed(project, room, subject)
        sessions.room_lock(project, room, create=True)
        selected = sessions.current(project, room)
        if selected is None:
            selected = sessions.create(project, room)
        if 'incarnation' in b and b['incarnation'] != selected['incarnation']: raise ControlError('scope_mismatch')
        if b.get('session') is None:
            if selected['incarnation'] != 1: raise ControlError('session_required')
        elif b['session'] != selected['session'] or b.get('incarnation', selected['incarnation']) != selected['incarnation']:
            raise ControlError('scope_mismatch')
        if selected['status'] != 'active': raise ControlError('session_ended')
        sid = selected['session']
        from . import lobby
        role, lobby_admitted = lobby.bind(project, room, subject, b, session=sid, endpoint=endpoint)
        display_name = b.get('display_name', subject)
        if not isinstance(display_name, str) or not 1 <= len(display_name.strip()) <= 120: raise ControlError('invalid_request')
        if ('manage_data' in actions and role not in ('host', 'cohost')) or (role == 'guest' and 'moderate_hands' in actions): raise ControlError('action_denied')
        granted = [a for a in actions if role in ('host', 'cohost') or a not in ('capture_video', 'capture_transcription')]
        endpoints.require_open(project, sid, subject, endpoint)
        signaling_url = nodes.place(project, sid)
        token = secrets.token_urlsafe(48)
        jti, connection = str(uuid.uuid4()), str(uuid.uuid4())
        claims = dict(v=1, iss='flock-local', aud='flock-participant', project=project, room=room,
                      subject=subject, endpoint=endpoint, actions=granted, role=role, role_policy='role' in b, display_name=display_name.strip(), session=sid,
                      incarnation=selected['incarnation'], connection=connection, jti=jti, exp=int(time.time())+ttl)
        claims.update(sessions.caption_policy(sid))
        if 'caption_title' in b:
            claims['caption_title'] = sessions.caption_title(b['caption_title'])
        insert('Grant', jti, ignore_links=True, project=project, subject=subject, endpoint=endpoint, actions=json.dumps(claims['actions']),
               session=sid, connection=connection, expires_at=datetime.fromtimestamp(claims['exp'], UTC).replace(tzinfo=None),
               token_hash=hashlib.sha256(token.encode()).hexdigest(), claims=json.dumps(claims))
        allowed(project, room, subject)
        result = dict(encrypted_token=encrypt(token), project=project, room=room, session=sid, incarnation=selected['incarnation'], protocol=1, lobbyProtocol=1)
        if signaling_url:
            result['signaling_url'] = signaling_url
        if lobby_admitted:
            result['admission'] = dict(status='admitted', role=role)
        return result
    operation_id = b.get('operation_id', str(uuid.uuid4()))
    expected = b.get('expected_resource_version')
    if expected is None:
        stored = execute_fast(project, operation_id, dict(kind='issue_grant', payload=b), apply, ignore_links=True)
    else:
        stored = execute(project, operation_id, dict(kind='issue_grant', payload=b), expected, apply)
    out = dict(stored)
    if 'encrypted_token' in out:
        out['token'] = decrypt(out.pop('encrypted_token'))
    return out

def _supersede_endpoint(project, session, subject, endpoint):
    existing = frappe.db.sql(
        "SELECT name, status, `grant` FROM `tabConnection Intent` WHERE project=%s AND session=%s AND subject=%s AND endpoint=%s AND status IN ('intended','active') FOR UPDATE",
        (project, session, subject, endpoint), as_dict=True,
    )
    for old in existing:
        if old.status == 'active':
            from .webhooks import participant
            participant(json.loads(frappe.db.get_value('Grant', old.grant, 'claims')), 'participant_left')
        frappe.db.set_value('Connection Intent', old.name, 'status', 'released')


def consume(b):
    token = b.get('token')
    if not isinstance(token, str) or len(token)>4096:
        raise ControlError('invalid_grant')
    turn_requested = b.get('turn_requested', True)
    if type(turn_requested) is not bool:
        raise ControlError('invalid_request')
    grant_meta = frappe.db.get_value('Grant', {'token_hash': hashlib.sha256(token.encode()).hexdigest()}, ['name', 'project', 'session', 'claims'], as_dict=True)
    if not grant_meta: raise ControlError('invalid_grant')
    meta_claims = json.loads(grant_meta.claims)
    if grant_meta.project != b.get('project') or meta_claims['room'] != b.get('room'):
        raise ControlError('scope_mismatch')
    gid = grant_meta.name
    policy = limits.get_limits(grant_meta.project) if not b.get('renew_connection') else None
    if policy and limits.requires_project_lock(policy):
        lock(grant_meta.project)
        policy = limits.get_limits(grant_meta.project)
    sessions.room_lock(b.get('project'), b.get('room'))
    encrypted = lock_session(grant_meta.session)
    rows = frappe.db.sql('select * from `tabGrant` where name=%s for update', gid, as_dict=True)
    grant = frappe._dict(rows[0])
    claims = json.loads(grant.claims)
    if claims['project'] != b.get('project') or claims['room'] != b.get('room'):
        raise ControlError('scope_mismatch')
    if b.get('protocol') != 1:
        raise ControlError('unsupported_protocol')
    if encrypted:
        raise ControlError('e2ee_unsupported')
    def apply():
        endpoints.require_open(grant.project, grant.session, grant.subject, grant.endpoint)
        allowed(grant.project, claims['room'], claims['subject'])
        sessions.require_active(grant.project, claims['room'], grant.session)
        from .lobby import require_admitted
        require_admitted(claims)
        if claims['exp'] <= time.time():
            raise ControlError('grant_expired')
        if grant.consumed_at:
            raise ControlError('grant_replayed')
        previous = b.get('renew_connection')
        if not previous:
            _supersede_endpoint(grant.project, grant.session, grant.subject, grant.endpoint)
            limits.check_join(grant.project, grant.session, grant.subject, grant.endpoint, turn_requested=turn_requested, policy=policy)
        now_utc = datetime.now(UTC).replace(tzinfo=None)
        frappe.db.set_value('Grant', gid, 'consumed_at', now_utc)
        if previous:
            old = frappe.get_doc('Connection Intent', previous, for_update=True)
            if (old.project, old.session, old.subject, old.endpoint) != (grant.project, grant.session, grant.subject, grant.endpoint):
                raise ControlError('scope_mismatch')
            if old.status != 'active' or get_datetime(old.expires_at) <= now_utc:
                raise ControlError('authority_expired')
            frappe.db.set_value('Connection Intent', previous, dict(expires_at=grant.expires_at, grant=gid))
            claims['connection'] = previous
            claims['turn_allocated'] = bool(old.turn_allocated)
            return claims
        insert('Connection Intent', claims['connection'], ignore_links=True, project=grant.project, session=grant.session,
               subject=grant.subject, endpoint=grant.endpoint, connection_id=claims['connection'],
               grant=gid, status='intended', expires_at=grant.expires_at,
               turn_allocated=1 if turn_requested else 0, created_utc=now_utc)
        claims['turn_allocated'] = bool(turn_requested)
        endpoints.require_open(grant.project, grant.session, grant.subject, grant.endpoint)
        allowed(grant.project, claims['room'], claims['subject'])
        sessions.require_active(grant.project, claims['room'], grant.session)
        return claims
    return execute_fast(grant.project, b.get('operation_id', str(uuid.uuid4())), dict(kind='consume_grant', payload=b), apply, ignore_links=True)

def admit(b):
    """Single-transaction join admission: consume-grant plus activation.

    The gateway reserves placement first, then admits with that placement's
    execution generation in one transaction and one HTTP round trip. Grant
    single-use rides the Grant row lock; lifecycle/ban fencing rides the Room
    lock shared with ensure/end/moderate; receipt atomicity and idempotency ride
    execute_fast; metering and quarantine stores are untouched.
    """
    token = b.get('token')
    if not isinstance(token, str) or len(token) > 4096:
        raise ControlError('invalid_grant')
    turn_requested = b.get('turn_requested', True)
    if type(turn_requested) is not bool:
        raise ControlError('invalid_request')
    generation = name(b.get('generation'))
    grant_meta = frappe.db.get_value('Grant', {'token_hash': hashlib.sha256(token.encode()).hexdigest()}, ['name', 'project', 'session', 'claims'], as_dict=True)
    if not grant_meta: raise ControlError('invalid_grant')
    meta_claims = json.loads(grant_meta.claims)
    if grant_meta.project != b.get('project') or meta_claims['room'] != b.get('room'):
        raise ControlError('scope_mismatch')
    gid = grant_meta.name
    policy = limits.get_limits(grant_meta.project)
    if limits.requires_project_lock(policy):
        lock(grant_meta.project)
        policy = limits.get_limits(grant_meta.project)
    sessions.room_lock(b.get('project'), b.get('room'))
    encrypted = lock_session(grant_meta.session)
    rows = frappe.db.sql('select * from `tabGrant` where name=%s for update', gid, as_dict=True)
    grant = frappe._dict(rows[0])
    claims = json.loads(grant.claims)
    if claims['project'] != b.get('project') or claims['room'] != b.get('room'):
        raise ControlError('scope_mismatch')
    if b.get('protocol') != 1:
        raise ControlError('unsupported_protocol')
    if encrypted:
        raise ControlError('e2ee_unsupported')
    def fence():
        if lock_room(grant.project, claims['room']) is None:
            raise ControlError('not_found')
        endpoints.require_open(grant.project, grant.session, grant.subject, grant.endpoint)
        allowed(grant.project, claims['room'], claims['subject'])
        sessions.require_active(grant.project, claims['room'], grant.session)
    def apply():
        endpoints.require_open(grant.project, grant.session, grant.subject, grant.endpoint)
        allowed(grant.project, claims['room'], claims['subject'])
        sessions.require_active(grant.project, claims['room'], grant.session)
        from .lobby import require_admitted
        require_admitted(claims)
        if claims['exp'] <= time.time():
            raise ControlError('grant_expired')
        if grant.consumed_at:
            raise ControlError('grant_replayed')
        assignment = frappe.db.get_value('Execution Assignment',
            digest([grant.project, grant.session, generation]), ['lease_expires_at','status'], as_dict=True)
        now_utc = datetime.now(UTC).replace(tzinfo=None)
        if (not assignment or assignment.status == 'retired' or get_datetime(assignment.lease_expires_at) <= now_utc):
            raise ControlError('authority_expired')
        _supersede_endpoint(grant.project, grant.session, grant.subject, grant.endpoint)
        limits.check_join(grant.project, grant.session, grant.subject, grant.endpoint, turn_requested=turn_requested, policy=policy)
        frappe.db.set_value('Grant', gid, 'consumed_at', now_utc)
        insert('Connection Intent', claims['connection'], ignore_links=True, project=grant.project, session=grant.session,
               subject=grant.subject, endpoint=grant.endpoint, connection_id=claims['connection'],
               grant=gid, status='active', generation=generation,
               expires_at=grant.expires_at, turn_allocated=1 if turn_requested else 0, created_utc=now_utc)
        claims['turn_allocated'] = bool(turn_requested)
        from .webhooks import participant
        participant(claims,'participant_joined')
        return claims
    return execute_fast(grant.project, b.get('operation_id', str(uuid.uuid4())), dict(kind='admit', payload=b), apply, fence, ignore_links=True)

def release(b):
    project = name(b.get('project'))
    cid = b.get('connection')
    if not isinstance(cid, str):
        raise ControlError('scope_mismatch')
    initial = frappe.db.sql('SELECT i.`grant`, g.claims FROM `tabConnection Intent` i JOIN `tabGrant` g ON g.name = i.`grant` WHERE i.name = %s', cid, as_dict=True)
    if not initial: raise ControlError('scope_mismatch')
    initial_grant_id, claims = initial[0].grant, json.loads(initial[0].claims)
    sessions.room_lock(project, claims['room'])
    rows = frappe.db.sql('SELECT project, status, `grant` FROM `tabConnection Intent` WHERE name=%s FOR UPDATE', cid, as_dict=True)
    if not rows or rows[0].project != project: raise ControlError('scope_mismatch')
    locked = rows[0]
    def apply():
        if locked.status == 'active':
            from .webhooks import participant
            leave_claims = claims if locked.grant == initial_grant_id else json.loads(frappe.db.get_value('Grant', locked.grant, 'claims'))
            participant(leave_claims, 'participant_left')
        frappe.db.set_value('Connection Intent', cid, 'status', 'released')
        return dict(released=True)
    return execute_fast(project, b.get('operation_id', str(uuid.uuid4())), dict(kind='release_connection',payload=b), apply, ignore_links=True)
