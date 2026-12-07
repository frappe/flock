"""Private protocol-1 WSGI surface. No Frappe desk or generic document API exposed."""
import hmac
import json
import os
import random
from time import perf_counter, sleep
from pathlib import Path
from functools import partial
import frappe
from flock_control.authority import grants, enforcement, sessions, lobby, webhooks
from flock_control.processing import recording, runs, transcription
from flock_control.authority.operations import ControlError, digest, is_retryable_db_error
from flock_control.metering import ledger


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
    return dict(project=project, id=row.room_id)


def _operation(b):
    project = grants.backend(b.get('backend_authorization'))
    row = frappe.db.get_value('Operation', digest([project, b.get('operation_id')]), ['status', 'result'], as_dict=True)
    if not row:
        raise ControlError('not_found')
    enforcement.observe_closure(project, b.get('operation_id'))
    result = dict(status=row.status, result=json.loads(row.result), enforcement=frappe.db.get_value('Outbox', digest([project, b.get('operation_id')]), ['delivered_at', 'enforcement_receipt', 'assignment_receipts'], as_dict=True))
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


def application(environ, start_response):
    started = perf_counter()
    lock_ms = 0.0
    status = '200 OK'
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
        if path=='/operator/v1/usage-quarantine':
            from flock_control.metering.quarantine import authenticate
            operator=authenticate(environ.get('HTTP_AUTHORIZATION',''))
        elif not authenticated_worker:
            fleet = Path(os.environ['FLOCK_DATA_DIR'], 'fleet-secret').read_text().strip()
            if not hmac.compare_digest(environ.get('HTTP_AUTHORIZATION', ''), 'Bearer '+fleet):
                raise ControlError('invalid_fleet_credentials')
        protocol = environ.get('HTTP_X_FLOCK_PROTOCOL')
        # Processing workers run apart from control, and those deployed before the
        # Flock rename still send the old header. Everything else uses the new one.
        if protocol is None and authenticated_worker:
            protocol = environ.get('HTTP_X_JETBRIDGE_PROTOCOL')
        if protocol != '1':
            raise ControlError('unsupported_protocol')
        if environ.get('REQUEST_METHOD') != 'POST':
            raise ControlError('invalid_request')
        length = int(environ.get('CONTENT_LENGTH') or 0)
        maximum = 16384
        if path in ('/internal/v1/usage-checkpoints', '/internal/v1/usage-retirement'):
            maximum = 131072
        if capture_action == 'checkpoint':
            maximum = 65536
        if capture_action == 'append':
            maximum = 1_450_000
        if not 0 <= length <= maximum:
            raise ControlError('invalid_request')
        b = json.loads(environ['wsgi.input'].read(length) or '{}')
        if authenticated_worker:
            runs.authenticate_worker(environ.get('HTTP_AUTHORIZATION', ''),b)
        frappe.init(site='control.localhost', sites_path=os.getcwd())
        frappe.local.project_lock_ms = 0.0
        frappe.local.room_lock_ms = 0.0
        frappe.connect()
        frappe.db.sql("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
        frappe.db.sql("SET SESSION innodb_lock_wait_timeout = 5")
        # Cold framework initialization can read metadata before request dispatch.
        # Discard that pre-request transaction and BEGIN with the session profile;
        # no policy callback or request mutation has run at this point.
        frappe.db.rollback()
        path = environ['PATH_INFO']
        retryable = False
        if path == '/operator/v1/usage-quarantine':
            from flock_control.metering.quarantine import quarantine
            call = lambda: quarantine(b, operator)
        elif recording_action in recording.APPLICATION_ACTIONS:
            call = lambda: recording.application(recording_action, grants.backend(b.get('backend_authorization')), b['request'])
        elif recording_action is not None:
            call = lambda: recording.dispatch(recording_action, b)
        elif capture_action in ('artifact', 'ack'):
            call = lambda: transcription.application(capture_action, grants.backend(b.get('backend_authorization')), b['request'])
        elif capture_action is not None:
            source = {**b, 'source': source_id} if source_id else b
            call = lambda: transcription.dispatch(capture_action, source)
        elif processing_action is not None:
            call = lambda: runs.dispatch(processing_action, b)
        elif provisioning_action is not None:
            from flock_control import provisioning
            call = lambda: provisioning.dispatch(provisioning_action, b)
        else:
            prefix = '/internal/v1/'
            handler = _INTERNAL_ROUTES.get(path.removeprefix(prefix)) if path.startswith(prefix) else None
            if handler is None:
                raise ControlError('not_found')
            call = lambda: handler(b)
            retryable = True
        max_attempts = 3 if retryable else 1
        for attempt in range(max_attempts):
            try:
                result = call()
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
        if getattr(frappe.local, 'db', None):
            frappe.db.rollback()
        status = '404 Not Found' if e.code == 'not_found' else '403 Forbidden'
        result = dict(code=e.code, message=str(e))
    except Exception as error:
        if getattr(frappe.local, 'db', None):
            frappe.db.rollback()
        import traceback
        if capture_action is None and recording_action is None and provisioning_action is None:
            traceback.print_exc()
        elif recording_action is not None or provisioning_action is not None or capture_action in ('start', 'touch', 'stop'):
            # Processing and provisioning requests can contain credentials. Log exception
            # locations without the request, exception text, or local variables.
            frame = traceback.extract_tb(error.__traceback__)[-1]
            print(f'Processing error {type(error).__name__} in {Path(frame.filename).name}:{frame.lineno}', flush=True)
        status, result = '500 Internal Server Error', dict(code='control_unavailable')
    finally:
        lock_ms = getattr(frappe.local, 'project_lock_ms', 0.0)
        room_ms = getattr(frappe.local, 'room_lock_ms', 0.0)
        frappe.destroy()
    start_response(status, [('Content-Type','application/json'), ('Server-Timing', f'control;dur={(perf_counter()-started)*1000:.3f}, project_lock;dur={lock_ms:.3f}, room_lock;dur={room_ms:.3f}')])
    return [json.dumps(result).encode()]
