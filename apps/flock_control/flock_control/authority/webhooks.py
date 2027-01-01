"""Transactional app events; delivery leases never span network IO."""
import hashlib
import hmac
import ipaddress
import json
import os
import socket
import time
import uuid
from contextlib import suppress
from datetime import datetime, UTC
from urllib.parse import urlparse
import frappe
from frappe.utils.password import encrypt, decrypt
from .operations import ControlError, digest, insert, execute_fast


def _block_private_webhooks():
    allow = os.environ.get('FLOCK_WEBHOOK_ALLOW_PRIVATE')
    return allow != '1' and (os.environ.get('FLOCK_WEBHOOK_BLOCK_PRIVATE') == '1' or allow == '0')


def _max_attempts():
    try: return max(1, int(os.environ.get('FLOCK_WEBHOOK_MAX_ATTEMPTS') or 288))
    except ValueError: return 288


def _parse_ip_literal(host):
    try: return ipaddress.ip_address(host)
    except ValueError:
        try: return ipaddress.IPv4Address(socket.inet_aton(host))
        except OSError: return None


def _embedded_ipv4(ip):
    if not isinstance(ip, ipaddress.IPv6Address): return None
    if ip.ipv4_mapped is not None: return ip.ipv4_mapped
    if ip.sixtofour is not None: return ip.sixtofour
    if ip.teredo is not None: return ip.teredo[1]
    raw = int(ip)
    top96 = raw >> 32
    if top96 in (0x0064_FF9B_0000_0000_0000_0000, 0x0000_0000_0000_0000_FFFF_0000) or (top96 == 0 and raw > 1) or (raw >> 80) == 0x0064_FF9B_0001:
        return ipaddress.IPv4Address(raw & 0xFFFFFFFF)
    return None


_AWS_IPV6_IMDS = ipaddress.IPv6Address('fd00:ec2::254')


def _is_always_blocked(ip):
    if isinstance(ip, ipaddress.IPv4Address): return ip.packed[0] == 0 or ip.is_link_local or ip.is_multicast or ip.packed[0] >= 240
    if ip == _AWS_IPV6_IMDS or ip.is_unspecified or ip.is_link_local or ip.is_multicast or (int(ip) >> 118) == 0x3FB: return True
    embedded = _embedded_ipv4(ip)
    return embedded is not None and _is_always_blocked(embedded)


def _recording_privacy():
    allow = (
        os.environ.get('FLOCK_RECORDING_ALLOW_PRIVATE') == '1'
        or (frappe.conf.get('flock') or {}).get('FLOCK_RECORDING_ALLOW_PRIVATE') in (1, '1', True)
    )
    block = not allow and (
        os.environ.get('FLOCK_RECORDING_BLOCK_PRIVATE') == '1'
        or os.environ.get('FLOCK_PROFILE') == 'public'
    )
    return allow, block


def _check_tls_host(host, port=443):
    clean, (allow_private, block_private) = host.rstrip('.').lower(), _recording_privacy()
    ip = _parse_ip_literal(clean)
    if ip is not None:
        return not (_is_always_blocked(ip) or (not allow_private and not ip.is_global))
    try:
        resolved = socket.getaddrinfo(clean, port or 443, type=socket.SOCK_STREAM)
    except OSError:
        return not block_private
    return not any(
        (addr := _parse_ip_literal(entry[4][0])) is not None
        and (_is_always_blocked(addr) or (not allow_private and not addr.is_global))
        for entry in resolved
    )


def _validate_webhook_url(url):
    parsed = urlparse(url) if isinstance(url, str) else None
    if not parsed or parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password or parsed.fragment:
        raise ControlError('invalid_webhook')
    host, block_private = parsed.hostname.rstrip('.').lower(), _block_private_webhooks()
    ip = _parse_ip_literal(host)
    if ip is None:
        if block_private and ('.' not in host or host in ('localhost', 'localhost.localdomain') or host.endswith(('.localhost', '.local', '.internal'))):
            raise ControlError('invalid_webhook')
        return
    embedded = _embedded_ipv4(ip)
    if _is_always_blocked(ip) or (block_private and (not ip.is_global or (embedded is not None and not embedded.is_global))):
        raise ControlError('invalid_webhook')


def configure(project, b):
    url, secret = b.get('url'), b.get('secret')
    if url is not None:
        _validate_webhook_url(url)
        if not isinstance(secret, str) or not 32 <= len(secret) <= 256: raise ControlError('invalid_webhook_secret')
    frappe.db.sql('select name from `tabProject` where name=%s for update', project)
    current = frappe.db.get_value('Webhook Subscription', project, ['url', 'secret', 'key_id'], as_dict=True, for_update=True)
    if current and (current.url or '') == (url or ''):
        try:
            if not url or hmac.compare_digest(decrypt(current.secret).encode(), secret.encode()):
                return dict(configured=bool(url), key_id=current.key_id)
        except frappe.ValidationError:
            pass
    values = dict(project=project, url=url or '', secret=encrypt(secret) if url else '', key_id=uuid.uuid4().hex)
    if current:
        frappe.db.set_value('Webhook Subscription', project, values)
    else:
        insert('Webhook Subscription', project, **values)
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


WAITING_SWEEP_LIMIT, ENDING_SWEEP_LIMIT, IDLE_SWEEP_LIMIT = 100, 20, 20
_waiting_cursor = _ending_cursor = _idle_cursor = ''


def _sweep_rooms(query, cursor, limit, params=()):
    rows = frappe.db.sql(query, (*params, cursor, limit), as_dict=True)
    if not rows and cursor: rows = frappe.db.sql(query, (*params, '', limit), as_dict=True)
    return rows, (rows[-1].room_name if len(rows) == limit else '')


def _observe_room(phase, project, room):
    from . import sessions, lobby
    sessions.room_lock(project, room)
    if phase == 1: lobby.finish_waiters(project, room, expired=True)
    elif phase == 2: sessions.current(project, room)
    else:
        with suppress(ControlError): sessions.sweep_idle(project, room)


def claim(b):
    global _waiting_cursor, _ending_cursor, _idle_cursor
    if (b or {}).get('housekeeping', True) is not False:
        from . import sessions, enforcement, limits
        reconcile_now, intents = enforcement.reconcile_candidates(dict(webhooks=True))
        waiting, _waiting_cursor = _sweep_rooms("select r.name as room_name,r.project,r.room_id from `tabRoom` r join `tabWebhook Subscription` w on w.project=r.project where w.url!='' and r.has_waiting=1 and r.name>%s order by r.name limit %s", _waiting_cursor, WAITING_SWEEP_LIMIT)
        ending, _ending_cursor = _sweep_rooms("select distinct r.name as room_name,s.project,r.room_id from `tabSession` s join `tabRoom` r on r.name=s.room join `tabWebhook Subscription` w on w.project=s.project where s.status='ending' and w.url!='' and r.name>%s order by r.name limit %s", _ending_cursor, ENDING_SWEEP_LIMIT)
        idle, _idle_cursor = _sweep_rooms(sessions.IDLE_ROOMS, _idle_cursor, IDLE_SWEEP_LIMIT, sessions.idle_rooms_params())
        tasks = sorted(
            [(rn, 0, iname, (item, claims)) for rn, iname, item, claims in intents]
            + [(r.room_name, 1, '', r) for r in waiting]
            + [(r.room_name, 2, '', r) for r in ending]
            + [(r.room_name, 3, '', r) for r in idle],
            key=lambda e: (e[0], e[1], e[2]),
        )
        for _rn, phase, _k, target in tasks:
            if phase == 0: enforcement.apply_reconcile_item(target[0], target[1], reconcile_now)
            else: _observe_room(phase, target.project, target.room_id)
        limits.sweep_budget_alerts()
    now=time.time()
    rows=frappe.db.sql('''select e.name, e.project, e.payload from `tabWebhook Event` e
      where e.delivered=0 and e.next_at<=%s and e.lease_until<=%s
      and not exists(select 1 from `tabWebhook Event` older where older.room=e.room and older.delivered=0 and older.sequence<e.sequence)
      order by e.creation limit 20 for update skip locked''',(now,now),as_dict=True)
    subs={}
    if rows:
        projects=list({row.project for row in rows})
        for sub in frappe.db.sql(f"select name, url, secret, key_id from `tabWebhook Subscription` where name in ({','.join(['%s']*len(projects))})",tuple(projects),as_dict=True):
            subs[sub.name]=(sub.url,decrypt(sub.secret).encode() if sub.url and sub.secret else b'',sub.key_id)
    result=[]; timestamp=str(int(now))
    for row in rows:
        sub=subs.get(row.project)
        if not sub or not sub[0]: frappe.db.set_value('Webhook Event',row.name,'delivered',1); continue
        url,secret_bytes,key_id=sub; token=uuid.uuid4().hex
        frappe.db.set_value('Webhook Event',row.name,dict(lease_until=now+30,lease_token=token))
        signature=hmac.new(secret_bytes,(timestamp+'.'+row.payload).encode(),hashlib.sha256).hexdigest()
        result.append(dict(id=row.name,token=token,url=url,body=row.payload,headers={
          'content-type':'application/json','x-flock-idempotency-key':row.name,
          'x-flock-timestamp':timestamp,'x-flock-key-id':key_id,'x-flock-signature':signature}))
    return dict(events=result)


def ack(b):
    rows=frappe.db.sql('select name,project,attempts,lease_token,lease_until from `tabWebhook Event` where name=%s for update',b.get('id'),as_dict=True)
    token, ok = b.get('token'), b.get('ok') is True
    if not rows or not isinstance(token, str) or not token:
        raise ControlError('stale_delivery')
    row = rows[0]
    receipt = digest([token, ok])
    if not row.lease_until and row.lease_token == receipt:
        return dict(accepted=True)
    if not row.lease_until or row.lease_token != token:
        raise ControlError('stale_delivery')
    attempts = row.attempts + 1
    dead = not ok and attempts >= _max_attempts()
    frappe.db.set_value('Webhook Event',row.name,dict(delivered=1 if (ok or dead) else 0,dead_lettered=1 if dead else 0,
      attempts=attempts,next_at=time.time()+min(300,2**min(attempts,9)),lease_until=0,lease_token=receipt))
    if dead: print(json.dumps(dict(event='webhook_dead_lettered',id=row.name,project=row.project,attempts=attempts)),flush=True)
    return dict(accepted=True)
