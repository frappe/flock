"""Capture and batch processing under the durable processing-run contract."""

import hashlib
import hmac
import json
import os
import shutil
import subprocess
from datetime import datetime, UTC
from uuid import uuid4

import frappe

from flock_control.authority import limits, sessions, webhooks
from flock_control.authority.operations import ControlError, digest
from flock_control.processing import audio
from flock_control.processing import runs

POOL = 'transcription'
CAP_MS = 4 * 60 * 60 * 1000
LEASE_MS = 30_000
KEEP_MS = 7 * 24 * 60 * 60 * 1000
SEGMENT_MS = 15_000
MAX_SEGMENTS = 10_000
OPUS_BYTES_PER_SECOND = 4_000
CAPTURE_BYTES = CAP_MS // 1000 * 5 * OPUS_BYTES_PER_SECOND * 11 // 10
RATE = 24000
MODEL = {'identifier': 'morph/transcribe', 'configuration': {'vocabulary_version': 'frappe-v1'}}
WORKER_ACTIONS = {'claim', 'heartbeat', 'source', 'checkpoint', 'finish'}
GATEWAY_ACTIONS = {'metrics', 'start', 'touch', 'append', 'captioned', 'gap', 'audio-interrupted', 'stop', 'maintain', 'usage', 'usage-ack'}


def _row(query, values):
    return next(iter(frappe.db.sql(query, values, as_dict=True)), None)


def _capture(key, field='id'):
    return _row(f'select * from jb_capture where {field}=%s for update', key)


def _run(run):
    return runs._run({'run': run}, POOL)


def _key(body, field='run'):
    return runs._value(body, field, r'[a-f0-9]{32}')


def _text(value, limit):
    if not isinstance(value, str) or len(value) > limit or '\x00' in value:
        raise ControlError('invalid_capture_request')
    return value


def _offset(value):
    if type(value) is not int or not 0 <= value <= CAP_MS:
        raise ControlError('invalid_capture_timeline')
    return value


def _snap(row, reason=None):
    video_interrupted = row.video and _row('''select o.outcome from jb_recording o
        join jb_processing_run r on r.id=o.run where o.capture=%s
        and (o.outcome in ('partial','failed') or r.state='retry_wait' or r.attempt_count>1)''', row.id)
    return dict(capture=row.id, state='capturing' if row.ended is None else 'stopped',
                started_ms=row.started, max_ms=CAP_MS,
                **({'outputs': dict(video=True, transcription=bool(row.transcribe))} if row.video else {}),
                **({'transcription_interrupted': True} if row.audio_interrupted else {}),
                **({'video_interrupted': True} if video_interrupted else {}),
                **({'reason': reason} if reason else {}))


def _gap(row, start, end, reason):
    if end <= start:
        return
    gaps = json.loads(row.gaps)
    if len(gaps) >= MAX_SEGMENTS:
        gaps = [dict(start_ms=0, end_ms=max(end, *(g['end_ms'] for g in gaps)),
                     reason='source_interrupted')]
    else:
        gaps.append(dict(start_ms=start, end_ms=end, reason=reason))
    row.gaps = json.dumps(gaps)
    frappe.db.sql('update jb_capture set gaps=%s where id=%s', (row.gaps, row.id))


def _stop(row, now, reason, since_stop_ms=0):
    if row.ended is not None:
        return _snap(row)
    row.ended = max(row.started, min(now - since_stop_ms, row.started + CAP_MS))
    if row.transcribe and reason in ('service_restart', 'storage_limit', 'source_interrupted', 'capture_cap'):
        _gap(row, max(0, row.last_seen - row.started - SEGMENT_MS),
             max(0, row.ended - row.started), reason)
    if row.audio_interrupted:
        _gap(row, max(0, row.last_seen - row.started - SEGMENT_MS), row.ended - row.started, 'source_interrupted')
    frappe.db.sql('update jb_capture set ended=%s,stop_reason=%s where id=%s', (row.ended, reason, row.id))
    frappe.db.sql("update jb_processing_run set state='complete',active_scope=null where id=%s", row.id)
    capture_run = _run(row.id)
    runs._audit(capture_run, reason, now)
    if not row.transcribe:
        return _snap(row, reason)
    frappe.db.sql("""insert into jb_processing_run
        (id,kind,project,session,pool,gateway,configuration,output_refs,state,owner_until,retry_at)
        values (%s,'batch_transcription',%s,%s,%s,%s,%s,%s,'queued',0,%s)""",
        (row.job, row.project, capture_run.session, POOL, capture_run.gateway,
         capture_run.configuration, json.dumps(dict(capture=row.id, transcript=row.job)), now))
    frappe.db.sql('insert ignore into jb_transcription_project values (%s,0)', row.project)
    runs._audit(_run(row.job), 'queued', now)
    return _snap(row, reason)


def _purge(row):
    frappe.db.sql('delete from jb_capture_source where capture=%s', row.id)
    frappe.db.sql('delete from jb_capture_source_binding where capture=%s', row.id)
    frappe.db.sql('update jb_capture set bytes=0,names=%s,gaps=%s where id=%s', ('[]', '[]', row.id))


def _prune_workers(now):
    stale = now - LEASE_MS * 2
    for worker, in frappe.db.sql('select id from jb_transcription_worker where seen<=%s', stale):
        frappe.db.sql('delete from jb_transcription_worker where id=%s and seen<=%s', (worker, stale))


def _maintain(now):
    _prune_workers(now)
    rates = frappe.db.sql('select minute from jb_transcription_rate where minute<%s for update', now // 60_000 - 4)
    for minute, in rates:
        frappe.db.sql('delete from jb_transcription_rate where minute=%s', minute)
    overdue = frappe.db.sql("""select c.id from jb_capture c join jb_processing_run r on r.id=c.id
        where c.ended is null and r.owner_until<=%s""", now)
    for capture, in overdue:
        row = _capture(capture)
        _stop(row, _run(capture).owner_until, 'service_restart')
    expired = frappe.db.sql("""select c.id from jb_capture c join jb_processing_run r on r.id=c.job
        where c.outcome='failed' and c.bytes>0 and r.retry_at<=%s""", now - KEEP_MS)
    for capture, in expired:
        _purge(_capture(capture))


def _hint_names(row, values):
    if not isinstance(values, list) or len(values) > 100:
        raise ControlError('invalid_capture_request')
    names = json.loads(row.names)
    for value in values:
        value = _text(value, 200).strip()
        if value and value not in names and len(names) < 100:
            names.append(value)
    row.names = json.dumps(names, ensure_ascii=False)


def _limit(name, default):
    return int(os.environ.get('FLOCK_TRANSCRIPTION_' + name, default))


def _start(body, now):
    capture, gateway = _key(body), _key(body, 'gateway')
    project, room, session = (_text(body.get(key), 140) for key in ('project', 'room', 'session'))
    outputs = body.get('outputs', dict(video=False, transcription=True))
    if (not isinstance(outputs, dict) or set(outputs) != {'video', 'transcription'}
            or any(type(value) is not bool for value in outputs.values()) or not any(outputs.values())):
        raise ControlError('invalid_capture_request')
    video, transcribe = outputs['video'], outputs['transcription']
    existing = _capture(capture)
    if existing:
        run = _run(capture)
        if (run.project, run.session, run.gateway, existing.room, bool(existing.video), bool(existing.transcribe)) != (
                project, session, gateway, room, video, transcribe):
            raise ControlError('capture_conflict')
        return _started(existing)
    sessions.require_active(project, room, session, e2ee_error='capture_encrypted')
    scope = digest([project, room, 'source_capture'])
    if _row('select id from jb_processing_run where active_scope=%s', scope):
        raise ControlError('capture_busy')
    if transcribe and limits.speech_exhausted(project):
        raise ControlError('project_speech_limit')
    totals = frappe.db.sql("""select project,sum(ended is null) active,
        sum(if(ended is null,allowance,bytes)) reserved
        from jb_capture where transcribe=1 and (ended is null or bytes>0) group by project""", as_dict=True)
    allowance = _limit('CAPTURE_BYTES', CAPTURE_BYTES)
    total = sum(r.reserved for r in totals)
    own = next((r for r in totals if r.project == project), None)
    if transcribe and own and own.active >= _limit('PROJECT_ACTIVE', 2):
        raise ControlError('capture_capacity')
    if transcribe and ((own and own.reserved + allowance > _limit('PROJECT_BYTES', 2 * CAPTURE_BYTES))
            or total + allowance > _limit('STORAGE_BYTES', 6 * CAPTURE_BYTES)
            or shutil.disk_usage(os.environ.get('FLOCK_DATA_DIR', '.')).free - total - allowance
            < _limit('MIN_FREE_BYTES', 9 * 1024**3)):
        raise ControlError('capture_storage_limit')
    title = _text(body.get('title', ''), 160)
    names = frappe._dict(names='[]')
    _hint_names(names, body.get('names', []))
    job = uuid4().hex
    frappe.db.sql("""insert into jb_capture (id,job,project,room,started,title,names,gaps,allowance,last_seen,video,transcribe)
        values (%s,%s,%s,%s,%s,%s,%s,'[]',%s,%s,%s,%s)""",
        (capture, job, project, room, now, title, names.names, allowance if transcribe else 0, now, video, transcribe))
    frappe.db.sql("""insert into jb_processing_run
        (id,kind,project,session,pool,gateway,configuration,output_refs,state,active_scope,owner_until)
        values (%s,'source_capture',%s,%s,%s,%s,%s,%s,'capturing',%s,%s)""",
        (capture, project, session, POOL, gateway, json.dumps(MODEL),
         json.dumps(outputs), scope, now + runs.OWNER_MS))
    run = _run(capture)
    row = _capture(capture)
    if video:
        from flock_control.processing import recording
        recording.admit(row, run, body, now)
    runs._audit(run, 'capture_started', now)
    return _started(row)


def _started(row):
    """The start reply also tells the gateway it may send Opus segments."""
    return {**_snap(row), **({'audio': 'opus'} if row.transcribe and audio.available() else {})}


def _append(row, body, now, since_stop_ms):
    if not row.transcribe:
        raise ControlError('capture_output_disabled')
    if row.audio_interrupted:
        return _snap(row)
    source, start = _key(body, 'source'), _offset(body.get('start_ms'))
    pcm, stored, codec = _segment(body)
    if len(pcm) % 48:
        raise ControlError('invalid_capture_timeline')
    end = _offset(start + len(pcm) // 48)
    if end > now - row.started + 2000:
        raise ControlError('invalid_capture_timeline')
    sha = hashlib.sha256(pcm).hexdigest()
    old = _row('select digest from jb_capture_source where capture=%s and id=%s', (row.id, source))
    if old:
        if old.digest != sha:
            raise ControlError('capture_conflict')
        return _snap(row)
    count = frappe.db.sql('select count(*) from jb_capture_source where capture=%s', row.id)[0][0]
    free = shutil.disk_usage(os.environ.get('FLOCK_DATA_DIR', '.')).free
    if (row.bytes + len(stored) > row.allowance or count >= MAX_SEGMENTS
            or free - len(stored) < _limit('MIN_FREE_BYTES', 9 * 1024**3)):
        if row.video:
            _gap(row, start, max(start, min(now - since_stop_ms - row.started, CAP_MS)), 'storage_limit')
            row.audio_interrupted = 1
            frappe.db.sql('update jb_capture set audio_interrupted=1 where id=%s', row.id)
            return _snap(row)
        return _stop(row, now, 'storage_limit', since_stop_ms)
    speaker = _text(body.get('speaker_id'), 256)
    name = _text(body.get('speaker_name'), 200)
    opus_sha = hashlib.sha256(stored).hexdigest() if codec == 'opus' else None
    frappe.db._cursor.execute("""insert into jb_capture_source
        (capture,id,speaker_id,speaker_name,start_ms,end_ms,digest,opus_digest,size,pcm,codec)
        values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
        (row.id, source, speaker, name, start, end, sha, opus_sha, len(pcm), stored, codec))
    binding = body.get('binding')
    if binding is not None:
        connection = _text(binding.get('connection'), 140)
        generation = _text(binding.get('generation'), 140)
        observed = binding.get('observed')
        if type(observed) is not int or not row.started - 1000 <= observed <= now + 1000:
            raise ControlError('invalid_capture_timeline')
        authoritative = frappe.db.get_value('Connection Intent', connection,
                                             ['project', 'session', 'generation', 'subject'], as_dict=True)
        if not authoritative or (authoritative.project, authoritative.session, authoritative.generation,
                                 authoritative.subject) != (row.project, _run(row.id).session, generation, speaker):
            raise ControlError('scope_mismatch')
        frappe.db.sql('insert into jb_capture_source_binding values (%s,%s,%s,%s,%s)',
                      (row.id, source, connection, generation, observed))
    frappe.db.sql('update jb_capture set bytes=bytes+%s where id=%s', (len(stored), row.id))
    return _snap(row)


def _captioned(row, body):
    """Keep the text live captions already paid for, so the batch job skips this source."""
    source, text = _key(body, 'source'), _text(body.get('text'), 8000)
    frappe.db._cursor.execute('''update jb_capture_source set transcript=%s
        where capture=%s and id=%s and transcript is null''', (text, row.id, source))
    return _snap(row)


def _segment(body):
    """(decoded PCM, stored bytes, codec) of one appended segment."""
    if 'opus' not in body:
        pcm = bytes.fromhex(runs._value(body, 'pcm', r'[0-9a-f]{4,1440000}'))
        return pcm, pcm, 'pcm'
    opus = bytes.fromhex(runs._value(body, 'opus', r'[0-9a-f]{4,1440000}'))
    samples = body.get('samples')
    if type(samples) is not int or not 0 < samples <= 360_000:
        raise ControlError('invalid_capture_timeline')
    return _decode(opus, samples), opus, 'opus'


def _decode(opus, samples):
    try:
        return audio.decode(opus, samples)
    except audio.Undecodable as exc:
        raise ControlError('invalid_capture_request') from exc
    except (OSError, subprocess.SubprocessError) as exc:
        raise ControlError('control_unavailable') from exc


def _gateway(action, body, now, arrived):
    row = _capture(_key(body))
    if not row or _run(row.id).gateway != _key(body, 'gateway'):
        raise ControlError('not_found')
    if row.ended is not None:
        return _snap(row)
    run = _run(row.id)
    since = body.get('since_stop_ms', 0)
    if type(since) is not int or since < 0:
        raise ControlError('invalid_capture_request')
    since += max(0, now - arrived)
    capped = now - since >= row.started + CAP_MS
    if action == 'stop':
        reason = 'capture_cap' if capped else body.get('reason')
        if reason not in ('host_stop', 'last_leave', 'session_ended', 'capture_cap', 'source_interrupted'):
            reason = 'host_stop'
        return _stop(row, now, reason, since)
    if action == 'append':
        return _append(row, body, now, since)
    if action == 'captioned':
        return _captioned(row, body)
    if action == 'audio-interrupted':
        if not row.video or not row.transcribe:
            raise ControlError('capture_output_disabled')
        row.audio_interrupted = 1
        frappe.db.sql('update jb_capture set audio_interrupted=1 where id=%s', row.id)
    if action == 'gap':
        if not row.transcribe:
            raise ControlError('capture_output_disabled')
        _gap(row, _offset(body.get('start_ms')), _offset(body.get('end_ms')), 'source_interrupted')
    if action == 'touch':
        stopping = 'since_stop_ms' in body
        if not stopping:
            state = frappe.db.get_value('Session', run.session, ['status', 'e2ee_required'], as_dict=True)
            if capped or not state or state.status != 'active' or state.e2ee_required:
                return {**_snap(row, 'capture_cap' if capped else 'session_ended'), 'state': 'stopped'}
        frappe.db.sql('update jb_processing_run set owner_until=%s where id=%s', (now + runs.OWNER_MS, row.id))
        if not stopping and not row.audio_interrupted:
            _hint_names(row, body.get('names', []))
            frappe.db.sql('update jb_capture set names=%s,last_seen=%s where id=%s', (row.names, now, row.id))
    return _snap(row)


def _sources(capture):
    return frappe.db.sql("""select id source_id,speaker_id,speaker_name,start_ms,end_ms,
        size,digest sha256,24000 sample_rate,transcript from jb_capture_source
        where capture=%s order by start_ms,id""", capture, as_dict=True)


def _timestamp(ms):
    seconds = ms // 1000
    return f'{seconds // 3600:02}:{seconds // 60 % 60:02}:{seconds % 60:02}'


def _publish(run, row, now):
    sources = _sources(row.id)
    gaps = json.loads(row.gaps)
    for s in sources:
        if s.transcript is None:
            gaps.append(dict(start_ms=s.start_ms, end_ms=s.end_ms, reason='recognition_failed'))
    segments = [dict(source_id=s.source_id, speaker_id=s.speaker_id, speaker_name=s.speaker_name,
                     start_ms=s.start_ms, end_ms=s.end_ms, text=s.transcript)
                for s in sources if s.transcript and s.transcript.strip()]
    state = ('partial' if gaps else 'complete') if segments else 'failed'
    artifact = None
    if segments:
        lines = [(s['start_ms'], s['end_ms'], ' '.join(s['speaker_name'].splitlines()) + ': '
                  + ' '.join(s['text'].splitlines())) for s in segments]
        lines.extend((g['start_ms'], g['end_ms'],
                      '[Possible missing audio: ' + g['reason'].replace('_', ' ') + ']') for g in gaps)
        title = 'Partial transcript — speech may be missing within the marked intervals.' if gaps else 'Transcript'
        text = title + '\n\n' + ''.join(
            f'[{_timestamp(start)} - {_timestamp(end)}] {line}\n' for start, end, line in sorted(lines))
        artifact = json.dumps(dict(text=text, segments=segments, gaps=gaps, state=state), ensure_ascii=False)
    frappe.db._cursor.execute('update jb_capture set outcome=%s,artifact=%s where id=%s', (state, artifact, row.id))
    frappe.db.sql('update jb_processing_run set state=%s,retry_at=%s where id=%s', (state, now, run.id))
    runs._audit(run, 'outcome_' + state, now)
    webhooks.emit(row.project, row.room, 'transcription_completed', dict(
        capture=row.id, session=run.session, outcome=state, title=row.title, started_ms=row.started,
        artifact=run.id if artifact else None), event_id=digest([row.id, 'transcription_completed']))
    return dict(capture=row.id, state=state, artifact=run.id if artifact else None)


def _retry(run, row, now, attempt_state):
    runs._end_attempt(run, attempt_state, now)
    if run.attempt_count >= 4:
        return _publish(run, row, now)
    retry_at = now + 30_000 * 4 ** (run.attempt_count - 1)
    frappe.db.sql("update jb_processing_run set state='retry_wait',retry_at=%s where id=%s",
                  (retry_at, run.id))
    runs._audit(run, 'retry_scheduled', now)
    return dict(capture=row.id, state='retry_wait')


def _claim(now):
    expired = frappe.db.sql("""select r.id from jb_processing_run r join jb_processing_attempt a on a.id=r.attempt
        where r.pool=%s and r.kind='batch_transcription' and r.state='running' and a.lease_until<=%s""", (POOL, now))
    for run_id, in expired:
        _retry(_run(run_id), _capture(run_id, 'job'), now, 'lost')
    job = _row("""select r.id from jb_processing_run r join jb_transcription_project p on r.project=p.project
        where r.pool=%s and r.kind='batch_transcription' and r.state in ('queued','retry_wait') and r.retry_at<=%s
        order by p.last_claim,r.retry_at,r.id limit 1""", (POOL, now))
    if not job:
        return None
    run, row = _run(job.id), _capture(job.id, 'job')
    from secrets import token_hex
    credential, run.attempt = token_hex(32), uuid4().hex
    ordinal = run.attempt_count + 1
    frappe.db.sql("""insert into jb_processing_attempt (id,run,ordinal,state,credential_hash,lease_until)
        values (%s,%s,%s,'running',%s,%s)""", (run.attempt, run.id, ordinal, runs._hash(credential), now + LEASE_MS))
    frappe.db.sql("update jb_processing_run set state='running',attempt=%s,attempt_count=%s where id=%s",
                  (run.attempt, ordinal, run.id))
    runs._audit(run, 'claimed', now)
    frappe.db.sql("""update jb_transcription_project set last_claim=
        (select coalesce(max(sequence),0) from jb_processing_audit) where project=%s""", run.project)
    sources = _sources(row.id)
    for source in sources:
        source['complete'] = source.pop('transcript') is not None
    return dict(pool=POOL, run=run.id, attempt=run.attempt, credential=credential,
                work=dict(model=json.loads(run.configuration), sources=sources, gaps=json.loads(row.gaps),
                          hints=dict(title=row.title, participant_names=json.loads(row.names),
                                     vocabulary_version=json.loads(run.configuration)['configuration']['vocabulary_version'])))


def _worker(action, body, now):
    run = _run(_key(body))
    if not run or run.kind != 'batch_transcription' or run.attempt != body.get('attempt'):
        raise ControlError('processing_fenced')
    attempt = runs._attempt(run)
    credential = runs._value(body, 'credential', r'[a-f0-9]{64}')
    if not hmac.compare_digest(attempt.credential_hash, runs._hash(credential)):
        raise ControlError('processing_fenced')
    row = _capture(run.id, 'job')
    if action == 'finish' and row.outcome:
        return dict(capture=row.id, state=row.outcome, artifact=run.id if row.artifact else None)
    if run.state != 'running' or attempt.lease_until <= now:
        raise ControlError('processing_fenced')
    if action == 'heartbeat':
        frappe.db.sql('update jb_processing_attempt set lease_until=%s where id=%s', (now + LEASE_MS, attempt.id))
        return dict(remaining_ms=LEASE_MS)
    if action == 'finish':
        if body.get('retry') is True:
            return _retry(run, row, now, 'failed')
        discard = body.get('unsupported_model') is True
        if not discard and any(s.transcript is None for s in _sources(row.id)):
            raise ControlError('incomplete_transcription')
        runs._end_attempt(run, 'failed' if discard else 'complete', now)
        return _publish(run, row, now)
    source = _key(body, 'source')
    CaptureSource = frappe.qb.Table('jb_capture_source')
    rows = (
        frappe.qb.from_(CaptureSource)
        .select(
            CaptureSource.pcm,
            CaptureSource.codec,
            CaptureSource.size,
            CaptureSource.digest,
            CaptureSource.opus_digest,
            CaptureSource.transcript,
        )
        .where((CaptureSource.capture == row.id) & (CaptureSource.id == source))
        .run(as_dict=True)
    )
    entry = rows[0] if rows else None
    if not entry:
        raise ControlError('not_found')
    if action == 'source':
        if entry.codec != 'opus':
            return dict(pcm=entry.pcm.hex())
        if not entry.opus_digest or hashlib.sha256(entry.pcm).hexdigest() != entry.opus_digest:
            raise ControlError('capture_corrupted')
        pcm = _decode(entry.pcm, entry.size // 2)
        sha = hashlib.sha256(pcm).hexdigest()
        if sha != entry.digest:
            (
                frappe.qb.update(CaptureSource)
                .set(CaptureSource.digest, sha)
                .where((CaptureSource.capture == row.id) & (CaptureSource.id == source))
                .run()
            )
        return dict(pcm=pcm.hex())
    text = _text(body.get('text'), 8000)
    if entry.transcript is not None and entry.transcript != text:
        raise ControlError('checkpoint_conflict')
    if entry.transcript is None and body.get('transcribed') is True:
        sent = body.get('samples', entry.size // 2)
        if type(sent) is not int or not 0 < sent <= entry.size // 2:
            raise ControlError('invalid_capture_request')
        frappe.db.sql('insert into jb_transcription_rate values (%s,%s) on duplicate key update samples=samples+values(samples)',
                      (now // 60_000, entry.size // 2))
        binding = _row('select * from jb_capture_source_binding where capture=%s and source=%s', (row.id, source))
        if binding:
            observed = datetime.fromtimestamp(binding.observed / 1000, UTC).isoformat(timespec='milliseconds')
            observed = observed.replace('T', ' ').removesuffix('+00:00')
            payload = dict(project=row.project, connection=binding.connection, execution_generation=binding.generation,
                           source_id='transcription-' + source, boot_id=row.id, leg_type='transcription',
                           cumulative=str(sent), window_start=observed, window_end=observed)
            frappe.db.sql('insert into jb_transcription_usage values (%s,%s)', (source, json.dumps(payload)))
    frappe.db._cursor.execute('update jb_capture_source set transcript=%s where capture=%s and id=%s', (text, row.id, source))
    return dict(checkpointed=True)


def _metrics(now):
    queued = _row("""select count(*) jobs,coalesce(sum((select coalesce(sum(s.size),0) from jb_capture_source s
        where s.capture=c.id)),0) bytes,min(c.ended) oldest
        from jb_processing_run r join jb_capture c on c.job=r.id
        where r.pool=%s and r.kind='batch_transcription' and r.state in ('queued','retry_wait')""", POOL)
    running = frappe.db.sql("select count(*) from jb_processing_run where pool=%s and kind='batch_transcription' and state='running'", POOL)[0][0]
    healthy = frappe.db.sql('select count(*) from jb_transcription_worker where seen>%s', now - LEASE_MS)[0][0]
    retries, failures = frappe.db.sql("""select coalesce(sum(a.event='retry_scheduled'),0),
        coalesce(sum(a.event='outcome_failed'),0) from jb_processing_audit a
        join jb_processing_run r on a.run=r.id where r.pool=%s and r.kind='batch_transcription'""", POOL)[0]
    recent = frappe.db.sql('select coalesce(sum(samples),0) from jb_transcription_rate where minute>=%s',
                           now // 60_000 - 4)[0][0]
    return dict(queued_jobs=queued.jobs, queued_audio_seconds=float(queued.bytes) / 48_000,
                oldest_job_age_seconds=(now - queued.oldest) / 1000 if queued.oldest else 0,
                retries=int(retries), failures=int(failures), healthy_workers=healthy, active_jobs=running,
                processing_audio_seconds_per_second=float(recent) / RATE / 300)


def dispatch(action, body):
    if action not in WORKER_ACTIONS | GATEWAY_ACTIONS or not isinstance(body, dict):
        raise ControlError('invalid_processing_request')
    if action in WORKER_ACTIONS and body.get('pool') != POOL:
        raise ControlError('invalid_processor_credentials')
    arrived = runs.milliseconds()
    outputs = body.get('outputs')
    if action == 'start' and isinstance(outputs, dict) and outputs.get('video') is True:
        from flock_control.processing import recording
        runs._pool({'pool': recording.POOL}, create=True)
    runs._pool({'pool': POOL}, create=True)
    now = runs.milliseconds()
    if action in ('claim', 'start', 'maintain', 'touch'):
        _maintain(now)
    if action == 'start':
        frappe.db.savepoint('capture_admission')
        try:
            return _start(body, now)
        except ControlError:
            frappe.db.rollback(save_point='capture_admission')
            raise
    if action in ('claim', 'heartbeat') and 'worker' in body:
        worker = _key(body, 'worker')
        frappe.db.sql('insert into jb_transcription_worker values (%s,%s) on duplicate key update seen=values(seen)',
                      (worker, now))
    if action == 'claim':
        return _claim(now)
    if action == 'metrics':
        return _metrics(now)
    if action == 'maintain':
        return dict(ok=True)
    if action == 'usage':
        return [json.loads(payload) for payload, in frappe.db.sql(
            'select payload from jb_transcription_usage order by source limit 32')]
    if action == 'usage-ack':
        sources = body.get('sources')
        if not isinstance(sources, list) or len(sources) > 32:
            raise ControlError('invalid_capture_request')
        for source in sources:
            key = runs._value({'source': source}, 'source', r'transcription-[a-f0-9]{32}')
            frappe.db.sql('delete from jb_transcription_usage where source=%s', key.removeprefix('transcription-'))
        return dict(ok=True)
    if action in GATEWAY_ACTIONS:
        return _gateway(action, body, now, arrived)
    return _worker(action, body, now)


def application(action, project, body):
    runs._pool({'pool': POOL}, create=True)
    capture = _capture(_key(body, 'capture'))
    if not capture or capture.project != project or not capture.outcome:
        raise ControlError('not_found')
    if action == 'artifact' and capture.artifact:
        return json.loads(capture.artifact)
    if action == 'ack':
        if not capture.acknowledged:
            if capture.outcome in ('complete', 'partial'):
                _purge(capture)
            frappe.db.sql('update jb_capture set acknowledged=1 where id=%s', capture.id)
        return dict(acknowledged=True)
    raise ControlError('not_found')
