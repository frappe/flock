"""Transactional app events; delivery leases never span network IO."""
import hashlib
import hmac
import ipaddress
import json
import os
import time
import uuid
from datetime import datetime, UTC
from urllib.parse import urlparse
import frappe
from frappe.utils.password import encrypt, decrypt
from .operations import ControlError, digest, insert, execute_fast


def _block_private_webhooks():
    allow = os.environ.get('FLOCK_WEBHOOK_ALLOW_PRIVATE')
    if allow == '1':
        return False
    return os.environ.get('FLOCK_WEBHOOK_BLOCK_PRIVATE') == '1' or allow == '0'


def _max_attempts():
    try:
        return max(1, int(os.environ.get('FLOCK_WEBHOOK_MAX_ATTEMPTS') or 12))
    except ValueError:
        return 12


def _validate_webhook_url(url):
    parsed = urlparse(url) if isinstance(url, str) else None
    if not parsed or parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password or parsed.fragment:
        raise ControlError('invalid_webhook')
    if os.environ.get('FLOCK_WEBHOOK_ALLOW_PRIVATE') == '1':
        return
    host = parsed.hostname.rstrip('.').lower()
    block_private = _block_private_webhooks()
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        if block_private and (host == 'localhost' or host.endswith(('.localhost', '.local', '.internal'))):
            raise ControlError('invalid_webhook') from None
        return
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_unspecified or ip.is_link_local or ip.is_multicast or (ip.is_reserved and not ip.is_loopback):
        raise ControlError('invalid_webhook')
    if block_private and not ip.is_global:
        raise ControlError('invalid_webhook')


def configure(project, b):
    url, secret = b.get('url'), b.get('secret')
    if url is not None:
        _validate_webhook_url(url)
        if not isinstance(secret, str) or not 32 <= len(secret) <= 256: raise ControlError('invalid_webhook_secret')
    values=dict(project=project,url=url or '',secret=encrypt(secret) if url else '',key_id=uuid.uuid4().hex)
    frappe.db.sql('select name from `tabProject` where name=%s for update',project)
    if frappe.db.exists('Webhook Subscription',project): frappe.db.set_value('Webhook Subscription',project,values)
    else: insert('Webhook Subscription',project,**values)
    return dict(configured=bool(url),key_id=values['key_id'])


def ensure_room(project,b):
    from .sessions import room_lock
    room=b.get('room')
    if b.get('external_id',room)!=room: raise ControlError('invalid_external_id')
    settings=b.get('settings',{})
    if not isinstance(settings,dict) or set(settings)-{'meeting_type'} or settings.get('meeting_type','open') not in ('open','restricted'):
        raise ControlError('invalid_room_settings')
    room_lock(project,room,create=True)
    def apply():
        rid=digest([project,room])
        existing=frappe.db.get_value('Room',rid,'admission')
        if not existing: frappe.db.set_value('Room',rid,'admission',json.dumps(dict(meeting_type=settings.get('meeting_type','open'))))
        elif json.loads(existing).get('meeting_type','open')!=settings.get('meeting_type','open'): raise ControlError('room_settings_conflict')
        return dict(project=project,room=room,external_id=room,settings=settings)
    return execute_fast(project,b.get('operation_id'),dict(kind='ensure_room',payload=b),apply)


def emit(project,room,kind,data,event_id=None,*,stream_key=None):
    if not frappe.db.get_value('Webhook Subscription',project,'url'): return
    stream=digest([project,room,stream_key] if stream_key else [project,room])
    frappe.db.sql("""insert into `tabWebhook Stream` (name,creation,modified,owner,modified_by,docstatus,idx,project,room,sequence)
      values (%s,NOW(6),NOW(6),'Administrator','Administrator',0,0,%s,%s,0)
      on duplicate key update name=name""",(stream,project,room))
    row=frappe.db.sql('select sequence from `tabWebhook Stream` where name=%s for update',stream,as_dict=True)[0]
    if event_id and frappe.db.sql('select name from `tabWebhook Event` where name=%s for update',event_id): return
    sequence=row.sequence+1
    frappe.db.set_value('Webhook Stream',stream,'sequence',sequence)
    event_id=event_id or uuid.uuid4().hex
    payload=dict(id=event_id,type=kind,project=project,room=room,sequence=sequence,
                 timestamp=datetime.now(UTC).isoformat(),**data)
    insert('Webhook Event',event_id,project=project,room=stream,sequence=sequence,
           payload=json.dumps(payload,separators=(',',':')),attempts=0,next_at=0,lease_until=0,delivered=0)


def participant(claims,kind):
    if not frappe.db.get_value('Webhook Subscription',claims['project'],'url'): return
    row=frappe.db.sql('select admission from `tabRoom` where name=%s for update',digest([claims['project'],claims['room']]),as_dict=True)
    policy=json.loads((row[0].admission if row else None) or '{}')
    claims=dict(claims,role=policy.get('roles',{}).get(claims['subject'],claims.get('role','member')))
    emit(claims['project'],claims['room'],kind,{k:claims.get(k) for k in ('session','subject','connection','role')} | dict(guest=claims.get('role')=='guest'),digest([claims['project'],claims.get('presence',claims.get('connection')) if kind.startswith('lobby_') else claims.get('connection'),kind]) if kind.startswith(('participant_','lobby_')) else None)


def claim(b):
    if (b or {}).get('housekeeping', True):
        from . import sessions, enforcement, limits
        from .lobby import finish_waiters
        enforcement.reconcile(dict(webhooks=True))
        waiting=frappe.db.sql("select r.project,r.room_id from `tabRoom` r join `tabWebhook Subscription` w on w.project=r.project where w.url!='' and r.has_waiting=1 order by r.name limit 100",as_dict=True)
        for item in waiting:
            sessions.room_lock(item.project,item.room_id)
            finish_waiters(item.project,item.room_id,expired=True)
        ending=frappe.db.sql("select s.project,r.room_id from `tabSession` s join `tabRoom` r on r.name=s.room join `tabWebhook Subscription` w on w.project=s.project where s.status='ending' and w.url!='' order by r.name limit 20",as_dict=True)
        for item in ending:
            sessions.room_lock(item.project,item.room_id)
            sessions.current(item.project,item.room_id)
        limits.sweep_budget_alerts()
    now=time.time()
    rows=frappe.db.sql('''select e.name, e.project, e.payload from `tabWebhook Event` e
      where e.delivered=0 and e.next_at<=%s and e.lease_until<=%s
      and not exists(select 1 from `tabWebhook Event` older where older.room=e.room and older.delivered=0 and older.sequence<e.sequence)
      order by e.creation limit 20 for update skip locked''',(now,now),as_dict=True)
    subs={}
    if rows:
        projects=list({row.project for row in rows})
        placeholders=','.join(['%s']*len(projects))
        for sub in frappe.db.sql(f'select name, url, secret, key_id from `tabWebhook Subscription` where name in ({placeholders})',tuple(projects),as_dict=True):
            subs[sub.name]=(sub.url,decrypt(sub.secret).encode() if sub.url and sub.secret else b'',sub.key_id)
    result=[]
    timestamp=str(int(now))
    for row in rows:
        sub=subs.get(row.project)
        if not sub or not sub[0]:
            frappe.db.set_value('Webhook Event',row.name,'delivered',1)
            continue
        url,secret_bytes,key_id=sub
        token=uuid.uuid4().hex
        frappe.db.set_value('Webhook Event',row.name,dict(lease_until=now+30,lease_token=token))
        signature=hmac.new(secret_bytes,(timestamp+'.'+row.payload).encode(),hashlib.sha256).hexdigest()
        result.append(dict(id=row.name,token=token,url=url,body=row.payload,headers={
          'content-type':'application/json','x-flock-idempotency-key':row.name,
          'x-flock-timestamp':timestamp,'x-flock-key-id':key_id,'x-flock-signature':signature}))
    return dict(events=result)


def ack(b):
    rows=frappe.db.sql('select name,attempts,lease_token from `tabWebhook Event` where name=%s for update',b.get('id'),as_dict=True)
    if not rows or rows[0].lease_token!=b.get('token'): raise ControlError('stale_delivery')
    row=rows[0];attempts=row.attempts+1
    if b.get('ok') is True:
        delivered=1
    elif attempts>=_max_attempts() or b.get('dead_letter') is True:
        delivered=2
    else:
        delivered=0
    frappe.db.set_value('Webhook Event',row.name,dict(delivered=delivered,
      attempts=attempts,next_at=time.time()+min(300,2**min(attempts,9)),lease_until=0,lease_token=''))
    return dict(accepted=True)
