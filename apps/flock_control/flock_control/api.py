"""Private protocol-1 WSGI surface. No Frappe desk or generic document API exposed."""
import gzip
import hmac
import json
import os
import random
import zlib
from datetime import UTC, datetime
from time import perf_counter, sleep
from pathlib import Path
from functools import partial
import frappe
from flock_control import beacon, telemetry
from flock_control.authority import grants, enforcement, sessions, lobby, node_access, nodes, tern_nodes, webhooks
from flock_control.processing import recording, runs, transcription
from flock_control.authority.operations import ControlError, digest, is_retryable_db_error
from flock_control.metering import ledger


SMALLEST_COMPRESSED_BODY = 1024

_RATE_LIMIT_CODES = frozenset({
    'project_room_limit',
    'project_connection_limit',
    'project_turn_limit',
    'project_budget_exceeded',
    'project_recording_limit',
    'project_speech_limit',
})

_UNAVAILABLE_CODES = frozenset({
    'control_unavailable',
    'media_capacity',
    'recording_capacity',
    'recording_storage_limit',
    'capture_busy',
    'capture_capacity',
    'capture_storage_limit',
    'processing_busy',
    'processing_capacity',
    'replacement_unavailable',
    'telemetry_unavailable',
})


def _error_status(code: str) -> str:
    if code == 'not_found':
        return '404 Not Found'
    if code == 'e2ee_unsupported':
        return '422 Unprocessable Entity'
    if code in _RATE_LIMIT_CODES:
        return '429 Too Many Requests'
    if code in _UNAVAILABLE_CODES:
        return '503 Service Unavailable'
    return '403 Forbidden'


def _call_app(fn, action, b):
    return fn(action, grants.backend(b.get('backend_authorization')), b['request'])


def _backend_call(fn):
    def call(b):
        return fn(grants.backend(b.get('backend_authorization')), b['request'])
    return call


def _room(b):
    project = grants.backend(b.get('backend_authorization'))
    if project != b.get('project'):
        raise ControlError('scope_mismatch')
    row = frappe.db.get_value('Room', digest([project, b.get('room')]), ['project', 'room_id'], as_dict=True)
    if not row:
        raise ControlError('not_found')
    session = frappe.db.get_value('Session', dict(project=project, room=digest([project, row.room_id])), 'name', order_by='incarnation desc')
    participants = frappe.db.count('Connection Intent', dict(project=project, session=session, status='active',
        expires_at=['>', datetime.now(UTC).replace(tzinfo=None)])) if session else 0
    return dict(project=project, id=row.room_id, participants=participants)


def _operation(b):
    project = grants.backend(b.get('backend_authorization'))
    row = frappe.db.get_value('Operation', digest([project, b.get('operation_id')]), ['status', 'result', 'delivery_operation'], as_dict=True)
    if not row:
        raise ControlError('not_found')
    delivery = row.delivery_operation or digest([project, b.get('operation_id')])
    enforcement.observe_closure_key(project, delivery)
    parsed = json.loads(row.result)
    if isinstance(parsed, dict):
        parsed.pop('encrypted_token', None)
        parsed.pop('token', None)
    result = dict(status=row.status, result=parsed, enforcement=frappe.db.get_value('Outbox', dict(name=delivery, project=project), ['delivered_at', 'enforcement_receipt', 'assignment_receipts'], as_dict=True))
    if result['enforcement'] and result['enforcement'].delivered_at:
        result['enforcement'].delivered_at = result['enforcement'].delivered_at.isoformat() + 'Z'
    return result


def _health(b):
    frappe.db.sql('select 1')
    return dict(status='ok', protocol=1, execution_protocols=[1, 2], execution_cohorts=True)


_INTERNAL_ROUTES = {
    'issue-grant': _backend_call(grants.issue),
    'ensure-session': _backend_call(sessions.ensure),
    'get-session': _backend_call(sessions.get),
    'end-session': _backend_call(sessions.end),
    'lobby-enter': lobby.enter,
    'lobby-snapshot': lobby.snapshot,
    'lobby-decide': lobby.decide,
    'lobby-role': lobby.set_role,
    'lobby-leave': lobby.leave,
    'lobby-moderate': lobby.moderate,
    'room-policy': _backend_call(lobby.policy),
    'room-manage': _backend_call(lobby.manage),
    'webhook-configure': _backend_call(webhooks.configure),
    'ensure-room': _backend_call(webhooks.ensure_room),
    'webhook-claim': webhooks.claim,
    'webhook-ack': webhooks.ack,
    'inspect-grant': sessions.inspect_grant,
    'consume-grant': grants.consume,
    'release-connection': grants.release,
    'admit': grants.admit,
    'moderate': _backend_call(enforcement.moderate),
    'node-heartbeat': nodes.heartbeat,
    'datum-token': telemetry.node_token,
    'tern-datum-token': telemetry.tern_token,
    'beacon-resources': beacon.resources,
    'lease': enforcement.lease,
    'activate': enforcement.activate,
    'pending': enforcement.pending,
    'receipt': enforcement.receipt,
    'reconcile': enforcement.reconcile,
    'retire': enforcement.retire,
    'usage-checkpoint': ledger.accept,
    'usage-checkpoints': ledger.accept_batch,
    'usage-revision': ledger.revision,
    'usage-seal': partial(ledger.revision, seal=True),
    'usage-evidence': ledger.evidence,
    'usage-retirement': ledger.retirement,
    'room': _room,
    'operation': _operation,
    'health': _health,
}


def _read_body(environ, maximum):
    length = int(environ.get('CONTENT_LENGTH') or 0)
    if not 0 <= length <= maximum:
        raise ControlError('invalid_request')
    raw = environ['wsgi.input'].read(length)
    encoding = environ.get('HTTP_CONTENT_ENCODING', 'identity').strip().lower()
    if encoding == 'identity':
        return raw
    if encoding != 'gzip':
        raise ControlError('invalid_request')
    stream = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        body = stream.decompress(raw, maximum + 1)
    except zlib.error:
        raise ControlError('invalid_request') from None
    if len(body) > maximum or not stream.eof or stream.unused_data:
        raise ControlError('invalid_request')
    return body


def _accepts_gzip(header):
    wildcard = False
    for part in header.lower().split(','):
        coding, *parameters = (value.strip() for value in part.split(';'))
        quality = next((value[2:] for value in parameters if value.startswith('q=')), '1')
        try:
            willing = float(quality) > 0
        except ValueError:
            willing = False
        if coding == 'gzip':
            return willing
        if coding == '*':
            wildcard = willing
    return wildcard


def _encode_result(environ, result):
    body = json.dumps(result, separators=(',', ':')).encode()
    if len(body) < SMALLEST_COMPRESSED_BODY or not _accepts_gzip(environ.get('HTTP_ACCEPT_ENCODING', '')):
        return body, []
    return gzip.compress(body, 5, mtime=0), [('Content-Encoding', 'gzip')]


def _reset_request_locals():
    frappe.local.project_lock_ms = 0.0
    frappe.local.room_lock_ms = 0.0
    for attr in ('message_log', 'error_log', 'debug_log', 'locked_documents',
                 'rollback_observers', 'after_commit', 'before_commit',
                 'cache', 'request_cache', 'role_permissions'):
        val = getattr(frappe.local, attr, None)
        if hasattr(val, 'clear'):
            val.clear()
    flags = getattr(frappe.local, 'flags', None)
    if flags is not None:
        flags.clear()
        flags.currently_saving = []


def _ensure_frappe_session(reuse):
    if reuse and getattr(frappe.local, '_flock_session_ready', False) and getattr(frappe.local, 'db', None) is not None:
        try:
            conn = getattr(frappe.local.db, '_conn', None)
            if conn is not None:
                conn.ping(reconnect=False)
                _reset_request_locals()
                frappe.db.rollback()
                return
        except Exception:
            pass
        try:
            frappe.destroy()
        except Exception:
            pass
    frappe.init(site=os.environ.get('FLOCK_CONTROL_SITE', 'control.localhost'), sites_path=os.getcwd())
    _reset_request_locals()
    frappe.connect()
    frappe.db.sql("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
    frappe.db.sql("SET SESSION innodb_lock_wait_timeout = 5")
    frappe.db.rollback()
    if reuse:
        frappe.local._flock_session_ready = True


def warm_worker():
    if os.environ.get('FLOCK_CONTROL_REUSE_SESSION') != '1': return
    try: _ensure_frappe_session(True)
    except Exception as error:
        try: frappe.local._flock_session_ready = False
        except Exception: pass
        print(f'Control worker warm-up deferred: {type(error).__name__}: {error}', flush=True)


_FLEET_SECRET_CACHE = {'key': None, 'value': None}


def _fleet_secret(force=False):
    path = os.path.join(os.environ['FLOCK_DATA_DIR'], 'fleet-secret')
    st = os.stat(path)
    key = (path, st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
    if not force and _FLEET_SECRET_CACHE['key'] == key and _FLEET_SECRET_CACHE['value'] is not None:
        secret = _FLEET_SECRET_CACHE['value']
    else:
        secret = Path(path).read_text().strip()
        _FLEET_SECRET_CACHE.update(key=key, value=secret)
    if len(secret) < 32:
        raise ControlError('invalid_fleet_credentials')
    return secret


def application(environ, start_response):
    started = perf_counter()
    lock_ms = 0.0
    room_ms = 0.0
    status = '200 OK'
    reuse = os.environ.get('FLOCK_CONTROL_REUSE_SESSION') == '1'
    session_started = False
    try:
        path=environ.get('PATH_INFO','')
        processing_action = path.removeprefix('/internal/v1/processing-') if path.startswith('/internal/v1/processing-') else None
        capture_action = path.removeprefix('/internal/v1/transcription-') if path.startswith('/internal/v1/transcription-') else None
        recording_action = path.removeprefix('/internal/v1/recording-') if path.startswith('/internal/v1/recording-') else None
        provisioning_action = path.removeprefix('/internal/v1/provisioning-') if path.startswith('/internal/v1/provisioning-') else None
        source_id = None
        if capture_action and capture_action.startswith('source/'):
            capture_action, source_id = capture_action.split('/', 1)
        authenticated_worker = (processing_action in runs.WORKER_ACTIONS or capture_action in transcription.WORKER_ACTIONS
                                or recording_action in recording.WORKER_ACTIONS)
        operator=None
        access=node_secret=None
        if path=='/operator/v1/usage-quarantine':
            from flock_control.metering.quarantine import authenticate
            operator=authenticate(environ.get('HTTP_AUTHORIZATION',''))
        elif access := next((kind for kind in (node_access, tern_nodes)
                             if (auth := environ.get('HTTP_AUTHORIZATION', '')).startswith('Bearer ' + kind.PREFIX)), None):
            node_secret = auth.removeprefix('Bearer ')
            authenticated_worker = False
        elif not authenticated_worker:
            if not hmac.compare_digest(auth, 'Bearer ' + _fleet_secret()) and not hmac.compare_digest(auth, 'Bearer ' + _fleet_secret(force=True)):
                raise ControlError('invalid_fleet_credentials')
        protocol = environ.get('HTTP_X_FLOCK_PROTOCOL')
        if protocol != '1':
            raise ControlError('unsupported_protocol')
        if environ.get('REQUEST_METHOD') != 'POST':
            raise ControlError('invalid_request')
        maximum = 16384
        if path in ('/internal/v1/usage-checkpoints', '/internal/v1/usage-retirement'):
            maximum = 131072
        if capture_action == 'checkpoint':
            maximum = 65536
        if capture_action == 'append':
            maximum = 1_450_000
        b = json.loads(_read_body(environ, maximum) or '{}')
        if authenticated_worker:
            runs.authenticate_worker(environ.get('HTTP_AUTHORIZATION', ''),b)
        _ensure_frappe_session(reuse)
        session_started = True
        path = environ['PATH_INFO']
        node = access.authenticate(node_secret) if access else None
        node_action = path.removeprefix('/internal/v1/')
        retryable = False
        if path == '/operator/v1/usage-quarantine':
            from flock_control.metering.quarantine import quarantine
            call = partial(quarantine, b, operator)
        elif recording_action in recording.APPLICATION_ACTIONS:
            call = partial(_call_app, recording.application, recording_action, b)
        elif recording_action is not None:
            call = partial(recording.dispatch, recording_action, b)
        elif capture_action in ('artifact', 'ack'):
            call = partial(_call_app, transcription.application, capture_action, b)
        elif capture_action is not None:
            source = {**b, 'source': source_id} if source_id else b
            call = partial(transcription.dispatch, capture_action, source)
        elif processing_action is not None:
            call = partial(runs.dispatch, processing_action, b)
        elif provisioning_action is not None:
            from flock_control import provisioning
            call = partial(provisioning.dispatch, provisioning_action, b)
        else:
            prefix = '/internal/v1/'
            handler = _INTERNAL_ROUTES.get(path.removeprefix(prefix)) if path.startswith(prefix) else None
            if handler is None:
                raise ControlError('not_found')
            call = partial(handler, b)
            retryable = True
        max_attempts = 3 if retryable else 1
        for attempt in range(max_attempts):
            try:
                if node:
                    access.authorize(node, node_action, b)
                result = call()
                if node:
                    access.confirm(node, node_action, b)
                frappe.db.commit()
                break
            except Exception as db_err:
                if (retryable and attempt < max_attempts - 1
                        and is_retryable_db_error(db_err)):
                    frappe.db.rollback()
                    sleep(0.02 * (attempt + 1) + random.uniform(0.0, 0.03))
                    continue
                raise
    except ControlError as e:
        if session_started and getattr(frappe.local, 'db', None):
            frappe.db.rollback()
        status = _error_status(e.code)
        result = dict(code=e.code, message=str(e))
    except Exception as error:
        if session_started and getattr(frappe.local, 'db', None):
            try:
                frappe.db.rollback()
            except Exception:
                frappe.local._flock_session_ready = False
        if reuse and session_started:
            frappe.local._flock_session_ready = False
        if session_started:
            telemetry.record_error(error)
        import traceback
        if capture_action is None and recording_action is None and processing_action is None and provisioning_action is None:
            traceback.print_exc()
        elif (recording_action is not None or processing_action is not None or provisioning_action is not None
              or capture_action in ('start', 'touch', 'stop')):
            frame = traceback.extract_tb(error.__traceback__)[-1]
            print(f'Processing error {type(error).__name__} in {Path(frame.filename).name}:{frame.lineno}', flush=True)
        status, result = '500 Internal Server Error', dict(code='control_unavailable')
    finally:
        if session_started:
            lock_ms = getattr(frappe.local, 'project_lock_ms', 0.0)
            room_ms = getattr(frappe.local, 'room_lock_ms', 0.0)
            if not reuse or not getattr(frappe.local, '_flock_session_ready', False):
                frappe.destroy()
    body, encoding = _encode_result(environ, result)
    start_response(status, [('Content-Type','application/json'), ('Accept-Encoding', 'gzip'), *encoding, ('Server-Timing', f'control;dur={(perf_counter()-started)*1000:.3f}, project_lock;dur={lock_ms:.3f}, room_lock;dur={room_ms:.3f}')])
    return [body]
