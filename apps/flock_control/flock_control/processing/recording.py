"""Recording admission, attempt fencing, and durable application handoff."""

import hmac
import json
import os
import re
import shutil
import socket
import stat
from contextlib import suppress
from datetime import datetime, UTC
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import frappe
from frappe.query_builder import Case
from frappe.query_builder.functions import Coalesce, Count, Sum
from redis.exceptions import RedisError

from flock_control.authority import webhooks
from flock_control.authority.operations import ControlError, digest, is_retryable_db_error
from flock_control.processing import runs, transcription as capture

POOL = 'recording'
WORKER_ACTIONS = {'claim', 'heartbeat', 'ready', 'finish'}
GATEWAY_ACTIONS = {'attach', 'verify', 'status', 'maintain', 'usage', 'usage-ack'}
APPLICATION_ACTIONS = {'artifact', 'ack', 'delete', 'delivery-status', 'content-share'}
MAX_ATTEMPTS = 4
WORKER_TTL = 5_000
CONTENT_SHARE_TTL_S = 90
CONTENT_SHARE_SEQUENCE_TTL_S = 86_400
CONTENT_SHARE_KINDS = ('document', 'spreadsheet', 'presentation', 'whiteboard')
PEAK_BITS_PER_SECOND = 650_000 + 64_000
CAPTURE_BYTES = PEAK_BITS_PER_SECOND // 8 * capture.CAP_MS // 1000 * 11 // 10
STORAGE_BYTES = 4 * 1024**3


def _limit(name, default):
    return int(os.environ.get('FLOCK_RECORDING_' + name, default))


def _root():
    custom = os.environ.get('FLOCK_RECORDINGS_DIR')
    return Path(custom) if custom else Path(os.environ.get('FLOCK_DATA_DIR', '.'), 'recordings')


_REALM_RE = re.compile(r'^[a-zA-Z0-9._-]{1,64}$')


def _realm():
    realm = os.environ.get('FLOCK_RECORDING_REALM', 'default')
    if not _REALM_RE.fullmatch(realm):
        raise ValueError('invalid_recording_realm')
    return digest([realm])


_SAFE_HEX_RE = re.compile(r'^[0-9a-f]{16,64}$')


def _open_capture_dir(capture_id):
    if not isinstance(capture_id, str) or not _SAFE_HEX_RE.fullmatch(capture_id):
        raise ControlError('invalid_recording_result')
    root = _root()
    try:
        root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    try:
        return os.open(capture_id, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
    except FileNotFoundError:
        return None
    finally:
        os.close(root_fd)


def _regular_file_size(dir_fd, filename):
    try:
        fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return 0
    try:
        st = os.fstat(fd)
        return st.st_size if stat.S_ISREG(st.st_mode) else 0
    finally:
        os.close(fd)


def _sum_regular_files(capture_id):
    dir_fd = _open_capture_dir(capture_id)
    if dir_fd is None:
        return 0
    try:
        total = 0
        for name in os.listdir(dir_fd):
            try:
                st = os.lstat(name, dir_fd=dir_fd)
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode):
                total += st.st_size
        return total
    finally:
        os.close(dir_fd)


def _row(run):
    return capture._row('select * from jb_recording where run=%s and realm=%s for update', (run, _realm()))


def _touch_worker(body, now):
    worker = capture._key(body, 'worker')
    frappe.db.sql(
        'insert into jb_recording_worker (id,seen,realm) values (%s,%s,%s) on duplicate key update seen=values(seen)',
        (worker, now, _realm()),
    )


def admit(row, source, body, now):
    try:
        raw_url = body.get('recording_url', '')
        if not isinstance(raw_url, str) or not re.fullmatch(r'[!-~]{1,512}', raw_url):
            raise ValueError()
        url = urlsplit(raw_url)
        port = url.port
        valid_port = port is None or port > 0
        valid_scheme = (url.scheme == 'wss' or
                        (url.scheme == 'ws' and url.hostname in ('127.0.0.1', 'localhost', '::1') and bool(port)))
        if (not valid_scheme or not valid_port or not url.hostname or url.path != '/signal'
                or '@' in url.netloc or url.username or url.password or url.query or url.fragment):
            raise ValueError()
        if url.scheme == 'wss':
            host = url.hostname.rstrip('.').lower()
            allow_private = (
                os.environ.get('FLOCK_RECORDING_ALLOW_PRIVATE') == '1'
                or (frappe.conf.get('flock') or {}).get('FLOCK_RECORDING_ALLOW_PRIVATE') in (1, '1', True)
            )
            ip = webhooks._parse_ip_literal(host)
            if ip is not None:
                if webhooks._is_always_blocked(ip) or (not allow_private and not ip.is_global):
                    raise ValueError()
            else:
                try:
                    resolved = socket.getaddrinfo(host, port or 443, type=socket.SOCK_STREAM)
                except OSError:
                    if os.environ.get('FLOCK_RECORDING_BLOCK_PRIVATE') == '1':
                        raise ValueError() from None
                    resolved = []
                for entry in resolved:
                    addr = webhooks._parse_ip_literal(entry[4][0])
                    if addr is not None and (webhooks._is_always_blocked(addr) or (not allow_private and not addr.is_global)):
                        raise ValueError()
    except (TypeError, ValueError, AttributeError) as exc:
        raise ControlError('invalid_recording_gateway') from exc
    workers = frappe.db.sql('select count(*) from jb_recording_worker where seen>%s and realm=%s', (now - WORKER_TTL, _realm()))[0][0]
    capturing, finalizing, reserved = frappe.db.sql(
        """select coalesce(sum(outcome is null and captured_at is null),0),
        coalesce(sum(outcome is null and captured_at is not null),0),
        coalesce(sum(if(outcome is null,2*allowance,retained+source_bytes)),0)
        from jb_recording where realm=%s""",
        _realm(),
    )[0]
    max_finalizing = min(max(1, _limit('MAX_FINALIZING', 4)), max(1, workers * 2))
    if capturing >= min(workers, _limit('CAPACITY', 1)) or finalizing >= max_finalizing:
        raise ControlError('recording_capacity')
    project_limit = int(frappe.db.get_value('Project', row.project, 'max_concurrent_recordings') or 0)
    if project_limit > 0:
        project_active = frappe.db.sql(
            """select count(*) from jb_recording o join jb_processing_run r on r.id=o.run
               where o.realm=%s and o.outcome is null and o.captured_at is null and r.project=%s""",
            (_realm(), row.project),
        )[0][0]
        if project_active >= project_limit:
            raise ControlError('project_recording_limit')
    allowance = _limit('CAPTURE_BYTES', CAPTURE_BYTES)
    floor = _limit('MIN_FREE_BYTES', 9 * 1024**3)
    if (reserved + 2 * allowance > _limit('STORAGE_BYTES', STORAGE_BYTES)
            or shutil.disk_usage(_root().parent).free - reserved - 2 * allowance < floor):
        raise ControlError('recording_storage_limit')

    connection, generation = body.get('connection'), body.get('generation')
    if connection is not None:
        binding = frappe.db.get_value('Connection Intent', connection, ['project', 'session', 'generation'], as_dict=True)
        if not binding or (binding.project, binding.session, binding.generation) != (row.project, source.session, generation):
            raise ControlError('scope_mismatch')
    run = uuid4().hex
    frappe.db.sql('insert into jb_recording (capture,run,allowance,connection,generation,realm) values (%s,%s,%s,%s,%s,%s)',
                  (row.id, run, allowance, connection, generation, _realm()))
    frappe.db.sql("""insert into jb_processing_run
        (id,kind,project,session,pool,gateway,configuration,output_refs,state,owner_until)
        values (%s,'recording',%s,%s,%s,%s,%s,%s,'queued',%s)""",
        (run, row.project, source.session, POOL, source.gateway, json.dumps(dict(gateway_url=url.geturl())),
         json.dumps(dict(capture=row.id)), now + runs.OWNER_MS))
    runs._audit(runs._run({'run': run}, POOL), 'queued', now)


def _outcome(run, output, row, now, state, artifact=None):
    retained = artifact['bytes'] if artifact else 0
    source_bytes = max(0, _sum_regular_files(output.capture) - retained)
    frappe.db.sql('update jb_recording set outcome=%s,artifact=%s,retained=%s,source_bytes=%s where run=%s',
                  (state, json.dumps(artifact) if artifact else None, retained, source_bytes, run.id))
    frappe.db.sql('update jb_processing_run set state=%s,retry_at=%s where id=%s', (state, now, run.id))
    runs._audit(run, 'outcome_' + state, now)
    webhooks.emit(row.project, row.room, 'recording_completed', dict(
        capture=row.id, session=run.session, outcome=state, title=row.title, started_ms=row.started,
        artifact=run.id if artifact else None,
        media_started_ms=artifact['media_started_ms'] if artifact else None,
        gaps=artifact['gaps'] if artifact else []), event_id=digest([row.id, 'recording_completed']),
                  stream_key='recording')
    if artifact and output.connection:
        at = datetime.fromtimestamp(row.started / 1000, UTC).strftime('%Y-%m-%d %H:%M:%S.%f')[:-3]
        payload = dict(project=row.project, connection=output.connection, execution_generation=output.generation,
                       source_id='recording-' + run.id, boot_id=row.id, leg_type='recording',
                       cumulative=str(artifact['duration_ms']), window_start=at, window_end=at)
        frappe.db.sql('insert into jb_recording_usage values (%s,%s,%s)', (run.id, json.dumps(payload), _realm()))


def _retry(run, output, row, now, reason):
    runs._end_attempt(run, reason, now)
    if run.attempt_count >= MAX_ATTEMPTS:
        _outcome(run, output, row, now, 'failed')
        return
    runs._schedule_retry(run, now)


def _claim(body, now):
    _touch_worker(body, now)
    for run in frappe.db.sql("""select r.* from jb_processing_run r join jb_recording o on r.id=o.run
        where o.realm=%s and r.state in ('queued','running','retry_wait') order by r.owner_until,r.id for update""",
                             _realm(), as_dict=True):
        output = _row(run.id)
        row = capture._capture(output.capture)
        if run.state == 'running' and runs._attempt(run).lease_until <= now:
            _retry(run, output, row, now, 'lost')
            continue
        if run.state in ('queued', 'retry_wait') and run.retry_at <= now:
            attempt = runs._claim_attempt(run, now)
            return dict(**attempt, capture=row.id, started_ms=row.started, allowance=output.allowance, project=row.project,
                        min_free=_limit('MIN_FREE_BYTES', 9 * 1024**3), **_status(run, row, now, output))


def _status(run, row, now, output=None):
    owner_until = frappe.db.sql('select owner_until from jb_processing_run where id=%s', row.id)[0][0]
    live = row.ended is None and owner_until > now
    session = frappe.db.get_value('Session', run.session, ['status', 'e2ee_required'], as_dict=True)
    live = live and session and session.status == 'active' and not session.e2ee_required
    captured = output is not None and output.captured_at is not None
    return dict(live=bool(live), collect=bool(live and run.attempt_count == 1 and not captured),
                ended_ms=row.ended, stop_reason=row.stop_reason)


def _worker(action, body, now):
    run = runs._run(body, POOL)
    output = _row(run.id) if run else None
    if not output:
        raise ControlError('processing_fenced')
    row = capture._capture(output.capture)
    if action == 'finish' and output.outcome and run.attempt == body.get('attempt'):
        credential = runs._value(body, 'credential', r'[a-f0-9]{64}')
        if hmac.compare_digest(runs._attempt(run).credential_hash, runs._hash(credential)):
            return dict(state=output.outcome)
    runs._authorize(run, body, now, detached=True)
    if action == 'heartbeat':
        if body.get('worker') is not None:
            _touch_worker(body, now)
        if body.get('captured') is True:
            frappe.db.sql('update jb_recording set captured_at=coalesce(captured_at,%s) where run=%s', (now, run.id))
            output.captured_at = output.captured_at or now
        lease = runs._renew(run, now)
        return dict(**_status(run, row, now, output), remaining_ms=lease['remaining_ms'])
    status = _status(run, row, now, output)
    if action == 'ready':
        if not status['collect'] or not output.attached:
            raise ControlError('processing_fenced')
        if output.began is None:
            frappe.db.sql('update jb_recording set began=%s where run=%s', (now, run.id))
            runs._audit(run, 'renderer_ready', now)
        return dict(started=True, began_ms=output.began or now)
    if body.get('retry') is True:
        _retry(run, output, row, now, 'failed')
        return dict(state='retry_wait' if run.attempt_count < MAX_ATTEMPTS else 'failed')
    duration = body.get('duration_ms', 0)
    if type(duration) is not int or not 0 <= duration <= capture.CAP_MS + 1000:
        raise ControlError('invalid_recording_result')
    artifact = None
    state = 'failed'
    if duration:
        if output.began is None:
            raise ControlError('invalid_recording_result')
        try:
            dir_fd = _open_capture_dir(output.capture)
        except OSError as exc:
            raise ControlError('invalid_recording_result') from exc
        size = 0
        if dir_fd is not None:
            try:
                size = _regular_file_size(dir_fd, run.attempt + '.mp4')
            finally:
                os.close(dir_fd)
        if not 0 < size <= output.allowance:
            raise ControlError('invalid_recording_result')
        gaps = body.get('gaps', [])
        if not isinstance(gaps, list) or len(gaps) > 16 or any(
            not isinstance(gap, dict) or not all(type(gap.get(key)) is int for key in ('start_ms', 'end_ms'))
            or not 0 <= gap['start_ms'] <= gap['end_ms'] <= capture.CAP_MS for gap in gaps
        ):
            raise ControlError('invalid_recording_result')
        partial = bool(gaps or row.ended is None or row.stop_reason in ('source_interrupted', 'service_restart')
                       or run.attempt_count > 1 or body.get('partial') is True)
        state = 'partial' if partial else 'complete'
        artifact = dict(attempt=run.attempt, bytes=size, duration_ms=duration, gaps=gaps, state=state,
                        media_started_ms=output.began)
    runs._end_attempt(run, 'complete' if artifact else 'failed', now)
    _outcome(run, output, row, now, state, artifact)
    return dict(state=state)


_ATTEMPT_MEDIA_RE = re.compile(r'^[0-9a-f]{32}\.mp4(\.tmp)?$')
MAX_GC_FAILURES = 5


def _record_gc_failure(run, failures, exc, now, phase):
    failures += 1
    print(f'Recording {phase} error for run {run} (failures={failures}/{MAX_GC_FAILURES}): {type(exc).__name__}',
          flush=True)
    Record = frappe.qb.Table('jb_recording')
    frappe.qb.update(Record).set(Record.gc_failures, failures).set(
        Record.gc_next_at, now + min(3_600_000, 30_000 * (2 ** (failures - 1)))
    ).where(Record.run == run).run()


def _maintain(now):
    Record = frappe.qb.Table('jb_recording')
    Run = frappe.qb.Table('jb_processing_run')
    Worker = frappe.qb.Table('jb_recording_worker')
    frappe.qb.from_(Worker).delete().where((Worker.seen <= now - WORKER_TTL) & (Worker.realm == _realm())).run()
    for output in (
        frappe.qb.from_(Record)
        .select(Record.star)
        .where((Record.realm == _realm()) & (Record.cleaned == 0) & (Record.attempt_gc == 0)
               & (Record.outcome.isin(['complete', 'partial'])) & (Record.artifact.isnotnull())
               & (Record.gc_failures < MAX_GC_FAILURES) & (Record.gc_next_at <= now))
        .orderby(Record.gc_failures, Record.run)
        .limit(50)
        .for_update()
        .run(as_dict=True)
    ):
        try:
            keep = json.loads(output.artifact)['attempt'] + '.mp4'
            source_bytes = output.source_bytes or 0
            dir_fd = _open_capture_dir(output.capture)
            if dir_fd is not None:
                try:
                    for name in os.listdir(dir_fd):
                        if name == keep or not _ATTEMPT_MEDIA_RE.match(name):
                            continue
                        try:
                            st = os.lstat(name, dir_fd=dir_fd)
                        except OSError:
                            continue
                        if stat.S_ISREG(st.st_mode):
                            try:
                                os.unlink(name, dir_fd=dir_fd)
                            except FileNotFoundError:
                                pass
                    total_bytes = 0
                    for name in os.listdir(dir_fd):
                        try:
                            st = os.lstat(name, dir_fd=dir_fd)
                        except OSError:
                            continue
                        if stat.S_ISREG(st.st_mode):
                            total_bytes += st.st_size
                    source_bytes = max(0, total_bytes - (output.retained or 0))
                finally:
                    os.close(dir_fd)
            frappe.qb.update(Record).set(Record.attempt_gc, 1).set(Record.gc_failures, 0).set(Record.gc_next_at, 0).set(Record.source_bytes, source_bytes).where(Record.run == output.run).run()
        except Exception as exc:
            if is_retryable_db_error(exc):
                raise
            _record_gc_failure(output.run, int(output.get('gc_failures') or 0), exc, now, 'attempt GC')
    for output in (
        frappe.qb.from_(Record)
        .join(Run)
        .on(Run.id == Record.run)
        .select(Record.star)
        .where((Record.realm == _realm()) & (Record.gc_next_at <= now)
               & ((((Record.cleaned == 0) & (Record.acknowledged.isnotnull() | ((Record.outcome == 'failed') & (Run.retry_at <= now - capture.KEEP_MS))))
                   & (Record.gc_failures < MAX_GC_FAILURES))
                  | ((Record.deleted == 1) & (Record.retained > 0))))
        .orderby(Record.gc_failures, Record.run)
        .limit(50)
        .for_update()
        .run(as_dict=True)
    ):
        try:
            keep = json.loads(output.artifact)['attempt'] + '.mp4' if output.artifact and not output.deleted else None
            dir_fd = _open_capture_dir(output.capture)
            if dir_fd is not None:
                try:
                    for name in os.listdir(dir_fd):
                        if name == keep:
                            continue
                        try:
                            st = os.lstat(name, dir_fd=dir_fd)
                        except OSError:
                            continue
                        if stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
                            try:
                                os.unlink(name, dir_fd=dir_fd)
                            except FileNotFoundError:
                                pass
                finally:
                    os.close(dir_fd)
                if not keep:
                    root_fd = os.open(_root(), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                    try:
                        os.rmdir(output.capture, dir_fd=root_fd)
                    except FileNotFoundError:
                        pass
                    finally:
                        os.close(root_fd)
            frappe.qb.update(Record).set(Record.cleaned, 1).set(Record.gc_failures, 0).set(Record.gc_next_at, 0).set(Record.source_bytes, 0).set(Record.retained, Case().when(Record.deleted == 1, 0).else_(Record.retained)).where(Record.run == output.run).run()
        except Exception as exc:
            if is_retryable_db_error(exc):
                raise
            _record_gc_failure(output.run, int(output.get('gc_failures') or 0), exc, now, 'cleanup')
    metrics = (
        frappe.qb.from_(Record)
        .select(
            Coalesce(Sum(Case().when(Record.outcome.isnull(), 1).else_(0)), 0).as_('active'),
            Coalesce(Sum(Case().when(Record.outcome == 'partial', 1).else_(0)), 0).as_('partial'),
            Coalesce(Sum(Case().when(Record.outcome == 'failed', 1).else_(0)), 0).as_('failed'),
            Coalesce(Sum(Case().when((Record.deleted == 0) & (Record.gc_failures >= MAX_GC_FAILURES), 1).else_(0)), 0).as_('quarantined'),
            Coalesce(Sum(Case().when(Record.gc_failures > 0, 1).else_(0)), 0).as_('gc_error_rows'),
        )
        .where(Record.realm == _realm())
        .run(as_dict=True)[0]
    )
    workers = (
        frappe.qb.from_(Worker)
        .select(Count(Worker.id))
        .where((Worker.seen > now - WORKER_TTL) & (Worker.realm == _realm()))
        .run()[0][0]
    )
    return dict(active=int(metrics.active), partial=int(metrics.partial), failed=int(metrics.failed),
                quarantined=int(metrics.quarantined), gc_error_rows=int(metrics.gc_error_rows), healthy_workers=workers)


def dispatch(action, body):
    if action not in WORKER_ACTIONS | GATEWAY_ACTIONS or not isinstance(body, dict):
        raise ControlError('invalid_processing_request')
    if action in WORKER_ACTIONS and body.get('pool') != POOL:
        raise ControlError('invalid_processor_credentials')
    now = runs.milliseconds()
    if action == 'status':
        row = capture._row('''select o.began,o.outcome from jb_recording o join jb_processing_run r on r.id=o.run
            where o.capture=%s and o.realm=%s and r.gateway=%s''', (capture._key(body), _realm(), body.get('gateway')))
        if not row:
            raise ControlError('not_found')
        return dict(ready=row.began is not None, outcome=row.outcome)
    runs._pool({'pool': POOL}, create=True)
    if action == 'claim':
        return _claim(body, now)
    if action == 'maintain':
        return _maintain(now)
    if action == 'usage':
        return [json.loads(value) for value, in frappe.db.sql('select payload from jb_recording_usage where realm=%s order by source limit 32', _realm())]
    if action == 'usage-ack':
        sources = body.get('sources')
        if not isinstance(sources, list) or len(sources) > 32:
            raise ControlError('invalid_processing_request')
        for source in sources:
            key = runs._value({'source': source}, 'source', r'recording-[a-f0-9]{32}')
            frappe.db.sql('delete from jb_recording_usage where source=%s and realm=%s', (key.removeprefix('recording-'), _realm()))
        return dict(ok=True)
    if action in ('attach', 'verify'):
        run = runs._gateway_row({**body, 'pool': POOL})
        output = _row(run.id)
        if not output:
            raise ControlError('processing_fenced')
        row = capture._capture(output.capture)
        runs._authorize(run, body, now, detached=True)
        if not _status(run, row, now, output)['collect'] or bool(output.attached) != (action == 'verify'):
            raise ControlError('processing_fenced')
        if action == 'attach':
            frappe.db.sql('update jb_recording set attached=1 where run=%s', run.id)
            runs._audit(run, 'recorder_attached', now)
        return dict(**runs._view(run, now), capture=row.id, project=row.project, room=row.room, session=run.session,
                    content_share=_content_share(run.session))
    return _worker(action, body, now)


def _content_share(session):
    with suppress(RedisError):
        return json.loads(frappe.cache.get(frappe.cache.make_key('content_share:' + session)) or 'null')
    return None


def _set_content_share(project, body):
    if not isinstance(body, dict) or set(body) != {'session', 'sequence', 'share'}:
        raise ControlError('invalid_content_share')
    session, sequence, share = body['session'], body['sequence'], body['share']
    if type(sequence) is not int or sequence < 0 or not isinstance(session, str):
        raise ControlError('invalid_content_share')
    if share is not None and not (
        isinstance(share, dict) and set(share) == {'title', 'sharer_name', 'kind'} and share['kind'] in CONTENT_SHARE_KINDS
        and all(isinstance(share[key], str) and 0 < len(share[key]) <= limit for key, limit in (('title', 200), ('sharer_name', 140)))
    ):
        raise ControlError('invalid_content_share')
    if not frappe.db.get_value('Session', dict(name=session, project=project, status='active'), for_update=True):
        raise ControlError('not_found')
    newest = frappe.cache.make_key('content_share_sequence:' + session)
    try:
        if sequence >= int(frappe.cache.get(newest) or 0):
            write = frappe.cache.pipeline(transaction=True)
            write.set(newest, sequence, ex=CONTENT_SHARE_SEQUENCE_TTL_S)
            write.set(frappe.cache.make_key('content_share:' + session), json.dumps(share), ex=CONTENT_SHARE_TTL_S)
            write.execute()
    except RedisError as error:
        raise ControlError('control_unavailable') from error
    return dict(ok=True)


def application(action, project, body):
    if action == 'content-share':
        return _set_content_share(project, body)
    runs._pool({'pool': POOL}, create=True)
    row = capture._capture(capture._key(body, 'capture'))
    if not row or row.project != project:
        raise ControlError('not_found')
    output = capture._row('select * from jb_recording where capture=%s and realm=%s for update', (row.id, _realm()))
    if not output or not output.outcome:
        raise ControlError('not_found')
    if action == 'delivery-status':
        return dict(acknowledged=output.acknowledged is not None)
    if action == 'artifact' and output.artifact and not output.deleted:
        return json.loads(output.artifact)
    if action == 'ack':
        frappe.db.sql('update jb_recording set acknowledged=coalesce(acknowledged,%s) where capture=%s',
                      (runs.milliseconds(), row.id))
        return dict(acknowledged=True)
    if action == 'delete' and output.acknowledged is not None:
        frappe.db.sql('update jb_recording set deleted=1,artifact=null where capture=%s', row.id)
        return dict(deleted=True)
    raise ControlError('not_found')
