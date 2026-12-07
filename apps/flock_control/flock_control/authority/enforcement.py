"""Durable moderation, closed owner assignment and at-least-once delivery.
Local native deadlines permit takeover after lease expiry plus skew margin.
"""
import json
import time
from datetime import datetime, timezone
import frappe
from frappe.utils import get_datetime, now_datetime
from .delivery import ENFORCEMENT_TOPICS
from .operations import ControlError, default_session_id, execute, execute_fast, digest, insert, lock_room, lock_session
from .grants import name, allowed
from . import sessions, endpoints

def moderate(project, b):
    kind = b.get('kind')
    if kind not in ('remove_participant','ban_subject','end_room','spotlight','close_endpoint') or not b.get('operation_id'):
        raise ControlError('invalid_request')
    room = name(b.get('room'))
    if kind == 'spotlight' and b.get('subject') is None:
        subject = None
    else:
        subject = name(b.get('subject')) if kind != 'end_room' else None
    endpoint = name(b.get('endpoint')) if kind == 'close_endpoint' else None
    if kind == 'close_endpoint' and b.get('session') is None: raise ControlError('session_required')
    def apply():
        rid = digest([project,room])
        # Order against concurrent activations of this room; unrelated rooms
        # share no project lock unless explicit version comparison was requested.
        if lock_room(project, room) is None: raise ControlError('not_found')
        selected = sessions.current(project, room)
        session = selected['session'] if selected else None
        if b.get('session') is not None and b['session'] != session: raise ControlError('scope_mismatch')
        if kind in ('remove_participant','spotlight') and selected and selected['incarnation'] > 1 and b.get('session') is None:
            raise ControlError('session_required')
        if kind == 'spotlight':
            if subject is not None:
                held = frappe.db.get_value('Connection Intent',
                    {'project': project, 'session': session, 'subject': subject,
                     'status': ['in', ['intended','active']]}, 'name')
                if not held: raise ControlError('not_found')
            frappe.db.set_value('Room',rid,'spotlight_subject',subject)
            return dict(accepted=True,project=project,room=room,session=session,subject=subject,reason=kind,connections=[],assignments={},unassigned=[])
        if kind == 'end_room':
            frappe.db.set_value('Room',rid,'status','ended')
            if selected and selected['status'] == 'active': frappe.db.set_value('Session',session,'status','ending')
        if kind == 'ban_subject':
            bans = json.loads(frappe.db.get_value('Room',rid,'banned_subjects') or '[]')
            frappe.db.set_value('Room',rid,'banned_subjects',json.dumps(sorted(set(bans+[subject]))))
        if kind in ('close_endpoint','remove_participant'):
            if not selected or selected['status'] != 'active': raise ControlError('session_ended')
            targets = [endpoint] if endpoint else frappe.get_all('Grant', filters=dict(project=project, session=session, subject=subject), pluck='endpoint', limit_page_length=0)
            for target in set(targets): endpoints.close(project, session, subject, target)
        if kind == 'remove_participant':
            # Removal revokes retained restricted-room admission as well as the
            # old endpoints, so a policy projection cannot silently readmit it.
            from . import lobby
            admission = lobby.load(project, room)
            admission['approved'] = [s for s in admission['approved'] if s != subject]
            lobby.save(project, room, admission)
        filters = dict(project=project,session=session,status=['in',['intended','active']])
        if kind in ('close_endpoint','remove_participant'): filters.pop('status')
        if endpoint: filters['endpoint'] = endpoint
        if subject: filters['subject']=subject
        connections = frappe.get_all('Connection Intent',filters=filters,pluck='name')
        from .webhooks import participant
        from .lobby import finish_waiters
        for cid in connections:
            intent=frappe.get_doc('Connection Intent',cid,for_update=True)
            if intent.status=='active': participant(json.loads(frappe.db.get_value('Grant',intent.grant,'claims')),'participant_left')
            frappe.db.set_value('Connection Intent',cid,'status','revoked')
        finish_waiters(project,room,subject=subject,session=session,endpoint=endpoint)
        assignments = {}
        unassigned = []
        for cid in connections:
            generation = frappe.db.get_value('Connection Intent',cid,'generation')
            if generation: assignments.setdefault(generation,[]).append(cid)
            elif kind not in ('close_endpoint','remove_participant'): unassigned.append(cid)
        return dict(accepted=True,project=project,room=room,session=session,subject=subject,reason=kind,connections=connections,assignments=assignments,unassigned=unassigned,**({'endpoint':endpoint} if endpoint else {}))
    if b.get('expected_resource_version') is None:
        return execute_fast(project,b['operation_id'],dict(kind=kind,payload=b),apply)
    return execute(project,b['operation_id'],dict(kind=kind,payload=b),b.get('expected_resource_version'),apply)

def lease(b):
    project, session, generation = b['project'], b['session'], name(b['generation'])
    protocol=b.get('execution_protocol',1)
    if protocol not in (1,2) or (protocol==1 and b.get('shard_id')): raise ControlError('unsupported_execution_protocol')
    shard=name(b.get('shard_id')) if protocol==2 else ''
    cohort=name(b.get('cohort_id')) if protocol==2 else ''
    # Per-session serialization (decision 0007): concurrent leases for
    # different rooms proceed together; takeover of one session stays atomic.
    session_room = frappe.db.get_value('Session', session, 'room')
    room_id = frappe.db.get_value('Room', session_room, 'room_id') if session_room else None
    sessions.room_lock(project, room_id)
    sessions.require_active(project, room_id, session)
    lock_session(session)
    if frappe.db.get_value('Session',session,'project') != project: raise ControlError('scope_mismatch')
    row = frappe.get_doc('Session', session)
    room = frappe.db.get_value('Room',row.room,'room_id')
    allowed(project,room,'')
    assignments = frappe.get_all('Execution Assignment',filters=dict(project=project,session=session),fields=['*'])
    identity=digest([project,session,generation])
    now=time.time()
    lease_seconds, skew_seconds = sessions.lease_settings()
    if any(a.generation == generation and a.status == 'retired' for a in assignments): raise ControlError('generation_retired')
    if any(a.generation == generation and ((a.shard_id or '') != shard or (a.cohort_id or '') != cohort) for a in assignments): raise ControlError('scope_mismatch')
    assignments = [a for a in assignments if a.status != 'retired']
    if protocol==2:
        foreign=[a for a in assignments if (a.cohort_id or '') != cohort]
        if any(get_datetime(a.lease_expires_at).replace(tzinfo=timezone.utc).timestamp()+skew_seconds > now for a in foreign): raise ControlError('replacement_unavailable')
        for a in foreign: frappe.db.set_value('Execution Assignment',a.name,'status','retired')
        assignments=[a for a in assignments if (a.cohort_id or '')==cohort and (a.shard_id or '')==shard]
    if any(a.name != identity for a in assignments):
        # The project lock serializes retirement and replacement in this transaction.
        if any(a.name == identity or get_datetime(a.lease_expires_at).replace(tzinfo=timezone.utc).timestamp()+skew_seconds > now for a in assignments):
            raise ControlError('replacement_unavailable')
        for a in assignments:
            frappe.db.set_value('Execution Assignment',a.name,'status','retired')
        assignments = []
    if assignments:
        old=assignments[0]
        if old.node_id != b['node_id'] or old.worker_id != b['worker_id']: raise ControlError('scope_mismatch')
        if get_datetime(old.lease_expires_at) <= datetime.now(timezone.utc).replace(tzinfo=None): raise ControlError('lease_expired')
        frappe.db.set_value('Execution Assignment',identity,'lease_expires_at',datetime.fromtimestamp(now+lease_seconds, timezone.utc).replace(tzinfo=None))
    else:
        insert('Execution Assignment',identity,project=project,session=session,node_id=b['node_id'],worker_id=b['worker_id'],generation=generation,shard_id=shard,cohort_id=cohort,execution_protocol=protocol,status='active',lease_expires_at=datetime.fromtimestamp(now+lease_seconds, timezone.utc).replace(tzinfo=None))
    return dict(expires_at=now+lease_seconds,generation=generation,shard_id=shard,cohort_id=cohort,execution_protocol=protocol)

def activate(b):
    # Room/Session first, then Intent, matching lifecycle and moderation.
    # No project-wide wait.
    identity = frappe.db.get_value('Connection Intent', b['connection'], ['session','project'], as_dict=True)
    if not identity or identity.project != b['project']: raise ControlError('scope_mismatch')
    rid = frappe.db.get_value('Session', identity.session, 'room')
    room_id = frappe.db.get_value('Room', rid, 'room_id')
    sessions.room_lock(b['project'], room_id)
    sessions.require_active(b['project'], room_id, identity.session)
    row=frappe.get_doc('Connection Intent',b['connection'],for_update=True)
    assignment=frappe.db.get_value('Execution Assignment',digest([b['project'],row.session,b['generation']]),['lease_expires_at','status'],as_dict=True)
    if row.project!=b['project'] or row.status!='intended' or get_datetime(row.expires_at)<=datetime.now(timezone.utc).replace(tzinfo=None) or not assignment or assignment.status == 'retired' or get_datetime(assignment.lease_expires_at)<=datetime.now(timezone.utc).replace(tzinfo=None): raise ControlError('authority_expired')
    grant=json.loads(frappe.db.get_value('Grant',row.grant,'claims'))
    endpoints.require_open(row.project, row.session, row.subject, row.endpoint)
    allowed(row.project,grant['room'],row.subject)
    frappe.db.set_value('Connection Intent',row.name,dict(status='active',generation=b['generation']))
    from .webhooks import participant
    participant(grant,'participant_joined')
    return dict(active=True)

RECONCILE_BATCH_LIMIT = 200


def pending(b):
    # Reads do not mark delivered: a lost response/crash redelivers the same row.
    if 'sessions' in b:
        selected = b['sessions']
        if not isinstance(selected, list) or len(selected)>1024: raise ControlError('invalid_request')
        if not selected: return []
        clauses, values = [], []
        for row in selected:
            if row['session'] == default_session_id(row['project'], row['room']):
                clauses.append("(project=%s and (JSON_VALUE(payload,'$.session')=%s or (JSON_VALUE(payload,'$.session') is null and JSON_VALUE(payload,'$.room')=%s)))")
                values.extend([row['project'], row['session'], row['room']])
            else:
                clauses.append("(project=%s and JSON_VALUE(payload,'$.session')=%s)")
                values.extend([row['project'], row['session']])
        topics = ','.join(['%s'] * len(ENFORCEMENT_TOPICS))
        session_ids = list(dict.fromkeys(row['session'] for row in selected))
        sids = ','.join(['%s'] * len(session_ids))
        rows=frappe.db.sql(f"""select name,payload,creation from `tabOutbox` FORCE INDEX (delivered_at_topic_session_id_index) where delivered_at is null
            and topic in ({topics})
            and session_id in ({sids})
            order by creation asc limit 100""", [*ENFORCEMENT_TOPICS, *session_ids], as_dict=True)
        legacy=frappe.db.sql(f"""select name,payload,creation from `tabOutbox` FORCE INDEX (delivered_at_topic_session_id_index) where delivered_at is null
            and topic in ({topics})
            and session_id is null
            and ("""+' or '.join(clauses)+") order by creation asc limit 100", [*ENFORCEMENT_TOPICS, *values], as_dict=True)
        merged = {row.name: row for row in (*legacy, *rows)}
        rows = sorted(merged.values(), key=lambda row: row.creation)[:100]
    else:
        rows=frappe.get_all('Outbox',filters={'delivered_at':['is','not set'],'topic':['in',ENFORCEMENT_TOPICS]},fields=['name','payload'],order_by='creation asc',limit_page_length=100)
    return [dict(id=r.name,payload=json.loads(r.payload)) for r in rows]

def receipt(b):
    project=b.get('project')
    # The Outbox row lock alone serializes concurrent receipts for different
    # generations; no project-wide wait. Legacy callers without a project
    # still serialize on the same row.
    row=frappe.get_doc('Outbox',b['id'],for_update=True)
    if project and row.project != project: raise ControlError('scope_mismatch')
    payload=json.loads(row.payload)
    # Freeze the assignment roster at command acceptance. A later owner cannot
    # acknowledge a different execution's native close barrier.
    assignments=payload.get('assignments')
    if assignments is None:  # Backward-compatible delivery of existing outbox rows.
        assignments={}
        for cid in payload['connections']:
            generation=frappe.db.get_value('Connection Intent',cid,'generation')
            if generation: assignments.setdefault(generation,[]).append(cid)
    generation=b['generation']
    if assignments and generation not in assignments: raise ControlError('scope_mismatch')
    receipts=json.loads(row.get('assignment_receipts') or '{}')
    if not receipts and row.delivered_at:
        saved=json.loads(row.enforcement_receipt or '{}')
        receipts=saved.get('assignments') or {saved.get('generation'):dict(observed_at=saved.get('observed_at'))}
    receipts.setdefault(generation,dict(observed_at=time.time()))
    delivered=all(g in receipts for g in assignments)
    result=dict(generation=generation,reason=payload['reason'],observed_at=time.time(),assignments=receipts)
    if not row.delivered_at:
        values=dict(assignment_receipts=json.dumps(receipts))
        if delivered:
            values.update(delivered_at=datetime.now(timezone.utc).replace(tzinfo=None),enforcement_receipt=json.dumps(result))
        frappe.db.set_value('Outbox',row.name,values)
    return dict(delivered=bool(row.delivered_at) or delivered,assignments=sorted(receipts),enforcement_receipt=json.loads(row.enforcement_receipt) if row.enforcement_receipt else (result if delivered else None))

def _scoped_reconcile_sql(now, unique_scopes, limit):
    placeholders = ','.join(['(%s,%s)'] * len(unique_scopes))
    params = [now]
    for proj, sess in unique_scopes:
        params.extend((proj, sess))
    params.append(limit)
    sql = f"""SELECT name, project, session, `grant` FROM (
        SELECT name, project, session, `grant`, expires_at,
            ROW_NUMBER() OVER (PARTITION BY project, session ORDER BY expires_at ASC, name ASC) AS rn
        FROM `tabConnection Intent`
        WHERE status IN ('intended', 'active') AND expires_at <= %s
          AND (project, session) IN ({placeholders})
    ) ranked
    ORDER BY rn ASC, expires_at ASC, name ASC
    LIMIT %s"""
    return sql, tuple(params)


def reconcile(b):
    # An expired intent cannot allocate or renew. Keep undelivered moderation rows
    # pending when a crashed worker's actual enforcement was not observed.
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    selected = b.get('sessions')
    if selected is not None and (not isinstance(selected,list) or len(selected)>1024): raise ControlError('invalid_request')
    scopes=[dict(project=name(r.get('project')),session=name(r.get('session'))) for r in selected] if selected is not None else [{}]
    rows=[]
    if b.get('webhooks'):
        # Start from configured projects and use the project index, rather than
        # scanning every historical Intent once per gateway delivery tick.
        Intent = frappe.qb.DocType('Connection Intent')
        Webhook = frappe.qb.DocType('Webhook Subscription')
        rows=(
            frappe.qb.from_(Webhook)
            .join(Intent)
            .on(Intent.project == Webhook.project)
            .select(Intent.name, Intent.project, Intent.session, Intent.grant)
            .where((Webhook.url != '') & (Intent.status.isin(['intended', 'active'])) & (Intent.expires_at <= now))
            .orderby(Intent.expires_at, Intent.name)
            .limit(RECONCILE_BATCH_LIMIT)
            .run(as_dict=True)
        )
        scopes=[]
    if scopes:
        if selected is None:
            Intent = frappe.qb.DocType('Connection Intent')
            rows = (
                frappe.qb.from_(Intent)
                .select(Intent.name, Intent.project, Intent.session, Intent.grant)
                .where((Intent.status.isin(['intended', 'active'])) & (Intent.expires_at <= now))
                .orderby(Intent.expires_at, Intent.name)
                .limit(RECONCILE_BATCH_LIMIT)
                .run(as_dict=True)
            )
        else:
            unique_scopes = list(dict.fromkeys((s['project'], s['session']) for s in scopes))
            sql, params = _scoped_reconcile_sql(now, unique_scopes, RECONCILE_BATCH_LIMIT)
            rows = frappe.db.sql(sql, params, as_dict=True)
    for item in sorted(rows[:RECONCILE_BATCH_LIMIT], key=lambda item: (item.project, item.session, item.name)):
        claims=json.loads(frappe.db.get_value('Grant',item.grant,'claims'))
        sessions.room_lock(item.project,claims['room'])
        intent=frappe.get_doc('Connection Intent',item.name,for_update=True)
        if intent.status not in ('intended','active') or get_datetime(intent.expires_at)>now: continue
        from .webhooks import participant
        if intent.status=='active': participant(claims,'participant_left')
        frappe.db.set_value('Connection Intent',item.name,'status','expired')
    return dict(reconciled=True)

def retire(b):
    # Trusted fleet only; gateway sends this after native router-close barrier.
    # Per-session serialization matches lease(); nothing else contends here.
    if frappe.db.exists('Session',b['session']):
        lock_session(b['session'])
    identity = digest([b['project'],b['session'],b['generation']])
    if frappe.db.exists('Execution Assignment',identity):
        frappe.db.set_value('Execution Assignment',identity,'status','retired')
    return dict(retired=True)


def observe_closure(project, operation_id):
    """Use durable native retirement proof, or a command with no native targets.

    Never infer enforcement from connection release, missing sockets or an ACK
    for a different generation. Non-retired owners still need native receipts.
    """
    key = digest([project, operation_id])
    row = frappe.get_doc('Outbox', key, for_update=True)
    if row.topic not in ('close_endpoint', 'remove_participant') or row.delivered_at:
        return
    payload = json.loads(row.payload)
    receipts = json.loads(row.assignment_receipts or '{}')
    for generation in payload['assignments']:
        status = frappe.db.get_value('Execution Assignment', digest([project, payload['session'], generation]), 'status')
        if status == 'retired': receipts.setdefault(generation, dict(proof='retired_assignment'))
    if all(g in receipts for g in payload['assignments']):
        frappe.db.set_value('Outbox', key, dict(delivered_at=datetime.now(timezone.utc).replace(tzinfo=None),
            assignment_receipts=json.dumps(receipts), enforcement_receipt=json.dumps(dict(reason=payload['reason'], assignments=receipts))))
