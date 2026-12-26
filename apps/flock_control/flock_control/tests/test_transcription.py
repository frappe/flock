import hashlib
from uuid import uuid4

import frappe
import pytest

from flock_control.authority.operations import ControlError
from flock_control.processing import runs, transcription as tx


def test_capture_restart_preserves_audio_and_fences_publication(session, monkeypatch):
    now = 100_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    capture = {**session, 'title': 'Weekly meeting', 'names': ['Ada']}
    opened = tx.dispatch('start', capture)
    assert opened['state'] == 'capturing'
    with pytest.raises(ControlError, match='capture_busy'):
        tx.dispatch('start', {**capture, 'run': uuid4().hex})
    pcm = b'\x00\x01' * 2400
    segment = uuid4().hex
    tx.dispatch('append', {**capture, 'source': segment, 'start_ms': 0,
                           'speaker_id': 'ada', 'speaker_name': 'Ada', 'pcm': pcm.hex()})
    now += 9000
    claim = tx.dispatch('claim', {'pool': tx.POOL})
    assert claim['work']['gaps'][0]['reason'] == 'service_restart'
    source = claim['work']['sources'][0]
    assert source['sha256'] == hashlib.sha256(pcm).hexdigest()
    with pytest.raises(ControlError, match='processing_fenced'):
        tx.dispatch('source', {**claim, 'run': uuid4().hex, 'source': segment})
    assert tx.dispatch('source', {**claim, 'source': segment})['pcm'] == pcm.hex()
    tx.dispatch('checkpoint', {**claim, 'source': segment, 'text': 'Hello.'})
    first = tx.dispatch('finish', claim)
    assert first['state'] == 'partial'
    assert tx.dispatch('finish', claim) == first
    result = tx.application('artifact', session['project'], {'capture': capture['run']})
    assert 'Ada: Hello.' in result['text']
    assert 'Possible missing audio' in result['text']
    assert frappe.db.sql('select size from jb_capture_source where capture=%s', capture['run'])
    tx.application('ack', session['project'], {'capture': capture['run']})
    assert not frappe.db.sql('select size from jb_capture_source where capture=%s', capture['run'])
    assert tx.application('artifact', session['project'], {'capture': capture['run']}) == result


def test_opus_segments_are_stored_compressed_and_served_as_the_pcm_the_worker_verifies(session, monkeypatch):
    import math
    import struct
    import subprocess

    from flock_control.processing import audio

    if not audio.available():
        pytest.skip('no ffmpeg')
    now = 100_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    capture = {**session, 'title': 'Weekly meeting', 'names': ['Ada']}
    assert tx.dispatch('start', capture)['audio'] == 'opus'
    samples = 2 * audio.RATE
    tone = b''.join(struct.pack('<h', round(8000 * math.sin(i / 10))) for i in range(samples))
    opus = subprocess.run([audio.ffmpeg(), '-v', 'error', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', 'pipe:0',
                           '-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg', 'pipe:1'],
                          input=tone, capture_output=True, check=True).stdout
    segment = {**capture, 'source': uuid4().hex, 'start_ms': 0, 'speaker_id': 'ada', 'speaker_name': 'Ada'}
    for bad, error in (({'opus': 'ff' * 64, 'samples': samples}, 'invalid_capture_request'),
                       ({'opus': opus.hex(), 'samples': samples * 2}, 'invalid_capture_request'),
                       ({'opus': opus.hex(), 'samples': 0}, 'invalid_capture_timeline')):
        with pytest.raises(ControlError, match=error):
            tx.dispatch('append', {**segment, **bad})
    now += 3000
    tx.dispatch('append', {**segment, 'opus': opus.hex(), 'samples': samples})
    held = frappe.db.sql('select bytes from jb_capture where id=%s', capture['run'])[0][0]
    assert held == len(opus) < len(tone) / 8
    queued = tx.dispatch('metrics', {})['queued_audio_seconds']
    tx.dispatch('stop', {**capture, 'reason': 'host_stop'})
    assert tx.dispatch('metrics', {})['queued_audio_seconds'] - queued == 2
    claim = tx.dispatch('claim', {'pool': tx.POOL})
    [source] = claim['work']['sources']
    assert (source['start_ms'], source['end_ms'], source['size']) == (0, 2000, len(tone))
    pcm = bytes.fromhex(tx.dispatch('source', {**claim, 'source': segment['source']})['pcm'])
    assert len(pcm) == source['size'] and hashlib.sha256(pcm).hexdigest() == source['sha256']

    CaptureSource = frappe.qb.Table('jb_capture_source')
    (
        frappe.qb.update(CaptureSource)
        .set(CaptureSource.digest, '0' * 64)
        .where((CaptureSource.capture == capture['run']) & (CaptureSource.id == segment['source']))
        .run()
    )
    refreshed = bytes.fromhex(tx.dispatch('source', {**claim, 'source': segment['source']})['pcm'])
    assert refreshed == pcm
    assert (
        frappe.qb.from_(CaptureSource)
        .select(CaptureSource.digest)
        .where((CaptureSource.capture == capture['run']) & (CaptureSource.id == segment['source']))
        .run()[0][0]
        == source['sha256']
    )

    (
        frappe.qb.update(CaptureSource)
        .set(CaptureSource.opus_digest, 'f' * 64)
        .where((CaptureSource.capture == capture['run']) & (CaptureSource.id == segment['source']))
        .run()
    )
    with pytest.raises(ControlError, match='capture_corrupted'):
        tx.dispatch('source', {**claim, 'source': segment['source']})


def test_captioned_sources_are_not_sent_to_the_worker_again(session, monkeypatch):
    now = 100_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    capture = {**session, 'title': 'Weekly meeting', 'names': ['Ada']}
    tx.dispatch('start', capture)
    captioned, unread = uuid4().hex, uuid4().hex
    for start, source in enumerate((captioned, unread)):
        tx.dispatch('append', {**capture, 'source': source, 'start_ms': start * 200,
                               'speaker_id': 'ada', 'speaker_name': 'Ada', 'pcm': 'ff00' * 2400})
    tx.dispatch('captioned', {**capture, 'source': captioned, 'text': 'Hello.'})
    tx.dispatch('captioned', {**capture, 'source': captioned, 'text': 'Changed.'})
    tx.dispatch('captioned', {**capture, 'source': uuid4().hex, 'text': 'Nobody.'})
    with pytest.raises(ControlError, match='not_found'):
        tx.dispatch('captioned', {**capture, 'gateway': uuid4().hex, 'source': unread, 'text': 'Forged.'})
    tx.dispatch('stop', {**capture, 'reason': 'host_stop'})
    tx.dispatch('captioned', {**capture, 'source': unread, 'text': 'Late.'})
    claim = tx.dispatch('claim', {'pool': tx.POOL})
    assert {s['source_id']: s['complete'] for s in claim['work']['sources']} == {captioned: True, unread: False}
    tx.dispatch('checkpoint', {**claim, 'source': unread, 'text': 'Bye.', 'transcribed': True})
    assert tx.dispatch('finish', claim)['state'] == 'complete'
    segments = tx.application('artifact', session['project'], {'capture': capture['run']})['segments']
    assert [s['text'] for s in segments] == ['Hello.', 'Bye.']


def test_fair_claim_checkpoint_retry_and_retention(session, monkeypatch):
    from flock_control.authority import sessions
    from flock_control.authority.operations import insert

    now = 200_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)

    def enqueue(scope):
        capture = {**scope, 'run': uuid4().hex}
        tx.dispatch('start', capture)
        source = uuid4().hex
        tx.dispatch('append', {**capture, 'source': source, 'start_ms': 0,
                               'speaker_id': 'ada', 'speaker_name': 'Ada', 'pcm': 'ff00' * 2400})
        tx.dispatch('stop', capture)
        return capture['run'], source

    first, _ = enqueue(session)
    now += 1
    second, _ = enqueue(session)
    other_project = uuid4().hex
    insert('Project', other_project, status='active', resource_version=0)
    other_session = sessions.ensure(other_project, dict(room='room', operation_id='ensure'))
    other, source = enqueue({**session, 'project': other_project, 'session': other_session['session']})

    job = tx.dispatch('claim', {'pool': tx.POOL})
    retry_at = 'select retry_at from jb_processing_run where id=%s'
    assert tx.dispatch('finish', {**job, 'retry': True}) == {'capture': first, 'state': 'retry_wait'}
    assert frappe.db.sql(retry_at, job['run'])[0][0] == now + 30_000
    alternate = tx.dispatch('claim', {'pool': tx.POOL})
    assert alternate['work']['sources'][0]['source_id'] == source
    with pytest.raises(ControlError, match='not_found'):
        tx.application('artifact', session['project'], {'capture': other})
    tx.dispatch('checkpoint', {**alternate, 'source': source, 'text': 'Hola.', 'transcribed': True})
    now += tx.LEASE_MS
    third = tx.dispatch('claim', {'pool': tx.POOL})
    assert tx.dispatch('finish', {**third, 'retry': True})['capture'] == second
    retry = tx.dispatch('claim', {'pool': tx.POOL})
    assert retry['run'] == job['run']
    assert retry['attempt'] != job['attempt']
    assert tx.dispatch('finish', {**retry, 'retry': True})['capture'] == first
    assert frappe.db.sql(retry_at, job['run'])[0][0] == now + 120_000

    now += 60_000
    for _ in range(12):
        retry = tx.dispatch('claim', {'pool': tx.POOL})
        if retry:
            tx.dispatch('finish', {**retry, 'retry': True})
        now += 60_000
    assert tx.application('artifact', other_project, {'capture': other})['text'].endswith('Ada: Hola.\n')
    with pytest.raises(ControlError, match='not_found'):
        tx.application('artifact', session['project'], {'capture': first})
    tx.application('ack', session['project'], {'capture': first})
    from frappe import db
    assert db.sql('select size from jb_capture_source where capture=%s', first)
    now += tx.KEEP_MS + 60_000
    tx.dispatch('maintain', {})
    assert not db.sql('select size from jb_capture_source where capture=%s', first)
    assert db.sql('select size from jb_capture_source where capture=%s', other)


def test_capture_cap_encryption_and_admission_limits(session, monkeypatch):
    from flock_control.authority import sessions

    now = 400_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    encrypted = sessions.ensure(session['project'], dict(room='encrypted', operation_id='encrypted'))
    frappe.db.set_value('Session', encrypted['session'], 'e2ee_required', 1)
    with pytest.raises(ControlError, match='capture_encrypted'):
        tx.dispatch('start', {**session, 'room': 'encrypted', 'session': encrypted['session']})
    monkeypatch.setenv('FLOCK_TRANSCRIPTION_STORAGE_BYTES', '1')
    with pytest.raises(ControlError, match='capture_storage_limit'):
        tx.dispatch('start', session)
    monkeypatch.delenv('FLOCK_TRANSCRIPTION_STORAGE_BYTES')
    monkeypatch.setenv('FLOCK_TRANSCRIPTION_PROJECT_ACTIVE', '1')
    monkeypatch.setattr(runs, 'OWNER_MS', tx.CAP_MS + 2000)
    tx.dispatch('start', session)
    second = sessions.ensure(session['project'], dict(room='second', operation_id='second-room'))
    with pytest.raises(ControlError, match='capture_capacity'):
        tx.dispatch('start', {**session, 'run': uuid4().hex, 'room': 'second', 'session': second['session']})
    now += tx.CAP_MS - 1
    assert tx.dispatch('touch', session)['state'] == 'capturing'
    now += 1
    assert tx.dispatch('touch', session)['reason'] == 'capture_cap'
    assert tx.dispatch('stop', {**session, 'reason': 'session_ended'})['reason'] == 'capture_cap'
    assert tx.dispatch('claim', {'pool': tx.POOL})['work']['sources'] == []


def test_final_audio_is_stored_after_the_session_closes_or_the_limit_passes(session, monkeypatch):
    began = now = 400_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    owner = runs.OWNER_MS
    monkeypatch.setattr(runs, 'OWNER_MS', tx.CAP_MS + 5000)
    tx.dispatch('start', session)
    monkeypatch.setattr(runs, 'OWNER_MS', owner)
    stopped = began + tx.CAP_MS - 1000
    now = stopped + 3000
    frappe.db.set_value('Session', session['session'], 'status', 'ended')
    assert tx.dispatch('touch', session)['state'] == 'stopped'
    assert tx.dispatch('touch', {**session, 'since_stop_ms': 3000})['state'] == 'capturing'
    now += owner - 1
    tx.dispatch('append', {**session, 'source': uuid4().hex, 'start_ms': tx.CAP_MS - 1100, 'speaker_id': 'ada',
                           'speaker_name': 'Ada', 'pcm': '0001' * 2400, 'since_stop_ms': now - stopped})
    tx.dispatch('stop', {**session, 'reason': 'last_leave', 'since_stop_ms': now - stopped})
    assert frappe.db.sql('select ended,stop_reason,gaps from jb_capture where id=%s', session['run']) == (
        (stopped, 'last_leave', '[]'),)
    assert len(tx.dispatch('claim', {'pool': tx.POOL})['work']['sources']) == 1


def test_waiting_for_the_pool_does_not_move_the_end_of_a_capture(session, monkeypatch):
    now = 400_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    tx.dispatch('start', session)
    now += 5000
    pool = runs._pool

    def slow_pool(*args, **kwargs):
        nonlocal now
        now += 3000
        return pool(*args, **kwargs)

    monkeypatch.setattr(runs, '_pool', slow_pool)
    tx.dispatch('stop', {**session, 'reason': 'host_stop', 'since_stop_ms': 1000})
    assert frappe.db.sql('select ended from jb_capture where id=%s', session['run']) == ((404_000,),)
