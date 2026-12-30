"""Processing control. Gateway demand and worker ownership have independent deadlines."""
import hashlib
import hmac
import json
import os
import re
import secrets
from datetime import UTC, datetime
from pathlib import Path
from time import time_ns
from urllib.parse import urlsplit
from uuid import uuid4

import frappe

from flock_control.authority import limits, sessions
from flock_control.authority.operations import ControlError, digest

LEASE_MS = 3000
OWNER_MS = 8000
CAPACITY = 32
LIVE_STATES = ('queued', 'running', 'retry_wait')
WORKER_ACTIONS = {'claim', 'heartbeat'}
GATEWAY_ACTIONS = {'start', 'touch', 'verify', 'cancel'}


def authenticate_worker(authorization, body):
    if not isinstance(body, dict):
        raise ControlError('invalid_processing_request')
    pool = _value(body, 'pool', r'[a-zA-Z0-9_-]{1,64}')
    keys_dir = os.environ.get('FLOCK_PROCESSING_KEYS_DIR')
    path = Path(keys_dir, pool) if keys_dir else Path(os.environ['FLOCK_DATA_DIR'], 'processing-workers', pool)
    try:
        key = path.read_text().strip()
    except FileNotFoundError:
        key = ''
    if len(key) < 32 or not hmac.compare_digest(authorization.encode(), ('Bearer ' + key).encode()):
        raise ControlError('invalid_processor_credentials')


def milliseconds():
    return time_ns() // 1_000_000


def _value(body, field, pattern):
    value = body.get(field)
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        raise ControlError('invalid_processing_request')
    return value


def _pool(body, create=False):
    name = _value(body, 'pool', r'[a-zA-Z0-9_-]{1,64}')
    if create:
        frappe.db.sql('insert into jb_processing_pool (name) values (%s) on duplicate key update name=name', name)
    exists = frappe.db.sql('select name from jb_processing_pool where name=%s for update', name)
    return name if exists else None


def _run(body, pool, *, kind=None):
    run = _value(body, 'run', r'[a-f0-9]{32}')
    if kind is not None:
        rows = frappe.db.sql('select * from jb_processing_run where id=%s and pool=%s and kind=%s for update',
                             (run, pool, kind), as_dict=True)
    else:
        rows = frappe.db.sql('select * from jb_processing_run where id=%s and pool=%s for update', (run, pool), as_dict=True)
    return rows[0] if rows else None


def _audit(row, event, now):
    frappe.db.sql('insert into jb_processing_audit (run,attempt,event,at_ms) values (%s,%s,%s,%s)',
                  (row.id, row.attempt, event, now))


def _attempt(row):
    return frappe.db.sql('select * from jb_processing_attempt where id=%s', row.attempt, as_dict=True)[0]


def _end_attempt(row, state, now):
    frappe.db.sql('update jb_processing_attempt set state=%s, lease_until=%s where id=%s',
                  (state, now, row.attempt))
    _audit(row, 'attempt_' + state, now)


def _cancel(row, reason, now):
    if row.state not in LIVE_STATES:
        return
    if row.state == 'running':
        _end_attempt(row, 'cancelled', now)
    frappe.db.sql("update jb_processing_run set state='cancelled',active_scope=null where id=%s", row.id)
    row.state = 'cancelled'
    _audit(row, reason, now)


def _refresh(row, now):
    if row.state not in LIVE_STATES:
        return
    state = frappe.db.get_value('Session', row.session, ['status', 'e2ee_required'], as_dict=True)
    if not state or state.status != 'active' or state.e2ee_required:
        _cancel(row, 'session_unavailable', now)
    elif row.owner_until <= now:
        _cancel(row, 'gateway_expired', now)
    elif row.state == 'running' and _attempt(row).lease_until <= now:
        _end_attempt(row, 'lost', now)
        _schedule_retry(row, now)


def _schedule_retry(row, now, delay=None):
    row.state = 'retry_wait'
    row.retry_at = now + (min(2000, 300 * 2 ** min(row.attempt_count - 1, 3)) if delay is None else delay)
    frappe.db.sql("update jb_processing_run set state='retry_wait',retry_at=%s where id=%s",
                  (row.retry_at, row.id))
    _audit(row, 'retry_scheduled', now)


def _live(pool):
    return frappe.db.sql("""select * from jb_processing_run
        where pool=%s and kind='live_speech' and state in ('queued','running','retry_wait') order by owner_until,id for update""",
        pool, as_dict=True)


def _view(row, now):
    result = dict(run=row.id, state=row.state)
    if row.state == 'running':
        result.update(attempt=row.attempt, remaining_ms=max(0, _attempt(row).lease_until - now))
    return result


def start(body):
    import socket
    from flock_control.authority import webhooks
    gateway = _value(body, 'gateway', r'[a-f0-9]{32}')
    run = _value(body, 'run', r'[a-f0-9]{32}')
    url = _value(body, 'url', r'[!-~]{1,512}')
    try:
        parsed = urlsplit(url)
        valid_url = (parsed.hostname and not parsed.username and not parsed.password
                     and not parsed.query and not parsed.fragment and parsed.path == '/processing'
                     and '@' not in parsed.netloc
                     and (parsed.scheme == 'wss' or
                          (parsed.scheme == 'ws' and parsed.hostname in ('127.0.0.1', '::1') and bool(parsed.port))))
        if valid_url and parsed.scheme == 'wss':
            host = parsed.hostname.rstrip('.').lower()
            allow_private = (
                os.environ.get('FLOCK_RECORDING_ALLOW_PRIVATE') == '1'
                or (frappe.conf.get('flock') or {}).get('FLOCK_RECORDING_ALLOW_PRIVATE') in (1, '1', True)
            )
            block_private = not allow_private and (
                os.environ.get('FLOCK_RECORDING_BLOCK_PRIVATE') == '1'
                or os.environ.get('FLOCK_PROFILE') == 'public'
            )
            ip = webhooks._parse_ip_literal(host)
            if ip is not None:
                if webhooks._is_always_blocked(ip) or (not allow_private and not ip.is_global):
                    valid_url = False
            else:
                try:
                    resolved = socket.getaddrinfo(host, parsed.port or 443, type=socket.SOCK_STREAM)
                except OSError:
                    if block_private:
                        valid_url = False
                    resolved = []
                for entry in resolved:
                    addr = webhooks._parse_ip_literal(entry[4][0])
                    if addr is not None and (webhooks._is_always_blocked(addr) or (not allow_private and not addr.is_global)):
                        valid_url = False
                        break
    except ValueError:
        valid_url = False
    if not valid_url:
        raise ControlError('invalid_processing_gateway')
    project, room, session = (body.get(field) for field in ('project','room','session'))
    if not all(isinstance(value, str) and 0 < len(value) <= 140 for value in (project, room, session)):
        raise ControlError('invalid_processing_request')
    configuration = json.dumps(dict(gateway_url=url, room=room), sort_keys=True)
    outputs = json.dumps(dict(captions='ephemeral'))
    exhausted = limits.speech_exhausted_recently(project)
    pool = _pool(body, create=True)
    now = milliseconds()
    existing = _run(body, pool, kind='live_speech')
    if existing:
        if (existing.project, existing.session, existing.gateway, existing.configuration) != (project, session, gateway, configuration):
            raise ControlError('processing_conflict')
        _refresh(existing, now)
        return _view(existing, now)
    sessions.require_active(project, room, session, e2ee_error='captions_encrypted')
    if exhausted:
        raise ControlError('project_speech_limit')
    live = _live(pool)
    for row in live:
        _refresh(row, now)
    if sum(row.state in LIVE_STATES for row in live) >= CAPACITY:
        raise ControlError('processing_capacity')
    scope = digest([project, session, 'live_speech'])
    selected = frappe.db.sql('select status,e2ee_required from tabSession where name=%s for update', session)
    if not selected or selected[0][0] != 'active' or selected[0][1]:
        raise ControlError('session_ended')
    if frappe.db.sql('select id from jb_processing_run where active_scope=%s and owner_until>%s', (scope, now)):
        raise ControlError('processing_busy')
    stale = frappe.db.sql('select * from jb_processing_run where active_scope=%s and owner_until<=%s for update',
                          (scope, now), as_dict=True)
    if stale:
        _cancel(stale[0], 'gateway_expired', now)
    frappe.db.sql("""insert into jb_processing_run
        (id,kind,project,session,pool,gateway,configuration,output_refs,state,active_scope,owner_until)
        values (%s,'live_speech',%s,%s,%s,%s,%s,%s,'queued',%s,%s)""",
        (run, project, session, pool, gateway, configuration, outputs, scope, now + OWNER_MS))
    row = _run(body, pool)
    _audit(row, 'queued', now)
    return _view(row, now)


def claim(body):
    pool = _pool(body)
    if not pool:
        return None
    now = milliseconds()
    for row in _live(pool):
        _refresh(row, now)
        if row.state not in ('queued', 'retry_wait') or row.retry_at > now:
            continue
        return _claim_attempt(row, now)
    return None


def _start_attempt(row, now, lease_ms=LEASE_MS):
    credential = secrets.token_hex(32)
    row.attempt, row.state = uuid4().hex, 'running'
    row.attempt_count += 1
    frappe.db.sql("""insert into jb_processing_attempt
        (id,run,ordinal,state,credential_hash,lease_until) values (%s,%s,%s,'running',%s,%s)""",
        (row.attempt, row.id, row.attempt_count, _hash(credential), now + lease_ms))
    frappe.db.sql("update jb_processing_run set state='running',attempt=%s,attempt_count=%s where id=%s",
                  (row.attempt, row.attempt_count, row.id))
    _audit(row, 'claimed', now)
    return credential


def _claim_attempt(row, now):
    credential = _start_attempt(row, now)
    return dict(**_view(row, now), pool=row.pool, credential=credential, kind=row.kind,
                url=json.loads(row.configuration)['gateway_url'])


def _verify_credential(attempt, body, credential=None):
    if credential is None:
        credential = _value(body, 'credential', r'[a-f0-9]{64}')
    return hmac.compare_digest(attempt.credential_hash, _hash(credential))


def _usage_payload(project, connection, generation, source_id, boot_id, leg_type, cumulative, timestamp_ms):
    at = datetime.fromtimestamp(timestamp_ms / 1000, UTC).strftime('%Y-%m-%d %H:%M:%S.%f')[:-3]
    return dict(project=project, connection=connection, execution_generation=generation,
                source_id=source_id, boot_id=boot_id, leg_type=leg_type,
                cumulative=str(cumulative), window_start=at, window_end=at)


def _ack_usage_sources(body, prefix, error_code='invalid_processing_request'):
    sources = body.get('sources')
    if not isinstance(sources, list) or len(sources) > 32:
        raise ControlError(error_code)
    return [
        _value({'source': source}, 'source', rf'{prefix}-[a-f0-9]{{32}}').removeprefix(prefix + '-')
        for source in sources
    ]


def _validate_dispatch(action, body, pool, worker_actions, gateway_actions):
    if action not in worker_actions | gateway_actions or not isinstance(body, dict):
        raise ControlError('invalid_processing_request')
    if action in worker_actions and body.get('pool') != pool:
        raise ControlError('invalid_processor_credentials')


def _hash(value):
    return hashlib.sha256(value.encode()).hexdigest()


def _gateway_row(body, *, kind=None):
    row = _run(body, _pool(body), kind=kind)
    if not row or row.gateway != body.get('gateway'):
        raise ControlError('not_found')
    return row


def touch(body):
    project = frappe.db.sql('select project from jb_processing_run where id=%s', _value(body, 'run', r'[a-f0-9]{32}'))
    exhausted = bool(project) and limits.speech_exhausted_recently(project[0][0])
    row = _gateway_row(body, kind='live_speech')
    now = milliseconds()
    _refresh(row, now)
    if row.state in LIVE_STATES and exhausted:
        _cancel(row, 'speech_limit', now)
        return dict(_view(row, now), reason='speech_limit')
    if row.state in LIVE_STATES:
        frappe.db.sql('update jb_processing_run set owner_until=%s where id=%s', (now + OWNER_MS, row.id))
    return _view(row, now)


def cancel(body):
    row = _gateway_row(body, kind='live_speech')
    now = milliseconds()
    _cancel(row, 'cancelled', now)
    return _view(row, now)


def _authorize(row, body, now, *, detached=False):
    credential = _value(body, 'credential', r'[a-f0-9]{64}')
    if (not row or row.state != 'running' or row.attempt != body.get('attempt')
            or (not detached and row.owner_until <= now)):
        raise ControlError('processing_fenced')
    attempt = _attempt(row)
    if attempt.lease_until <= now or not hmac.compare_digest(attempt.credential_hash, _hash(credential)):
        raise ControlError('processing_fenced')
    if not detached:
        state = frappe.db.get_value('Session', row.session, ['status', 'e2ee_required'], as_dict=True)
        if not state or state.status != 'active' or state.e2ee_required:
            raise ControlError('processing_fenced')


def verify(body):
    row = _gateway_row(body, kind='live_speech')
    now = milliseconds()
    _authorize(row, body, now)
    return _view(row, now)


def heartbeat(body):
    row = _run(body, _pool(body), kind='live_speech')
    now = milliseconds()
    _authorize(row, body, now)
    return _renew(row, now)


def _renew(row, now):
    frappe.db.sql('update jb_processing_attempt set lease_until=%s where id=%s', (now + LEASE_MS, row.attempt))
    return _view(row, now)


def dispatch(action, body):
    if (action not in WORKER_ACTIONS | GATEWAY_ACTIONS or not isinstance(body, dict)
            or body.get('pool') in ('recording', 'transcription')):
        raise ControlError('invalid_processing_request')
    return globals()[action](body)
