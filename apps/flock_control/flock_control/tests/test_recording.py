import threading
from unittest.mock import Mock
from uuid import uuid4

import frappe
import pytest
from redis.client import Pipeline
from redis.exceptions import ConnectionError as RedisConnectionError, TimeoutError as RedisTimeout

from flock_control.authority import sessions
from flock_control.authority.operations import ControlError
from flock_control.processing import runs, transcription as capture
from flock_control.tests.test_join_concurrency import connect, run_concurrent


@pytest.fixture
def capture_storage(monkeypatch, tmp_path):
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_RECORDING_REALM', uuid4().hex)
    for kind in ('RECORDING', 'TRANSCRIPTION'):
        monkeypatch.setenv(f'FLOCK_{kind}_CAPTURE_BYTES', str(1024**2))
        monkeypatch.setenv(f'FLOCK_{kind}_MIN_FREE_BYTES', '0')
    return tmp_path


def test_recording_realm_validation_and_isolation(session, monkeypatch, capture_storage):
    from flock_control.processing import recording

    first_realm = 'realm-' + uuid4().hex[:8]
    second_realm = 'realm-' + uuid4().hex[:8]
    monkeypatch.setenv('FLOCK_RECORDING_REALM', first_realm)
    worker = dict(pool='recording', worker=uuid4().hex)
    assert recording.dispatch('claim', worker) is None
    body = {**session, 'outputs': dict(video=True, transcription=False), 'recording_url': 'ws://127.0.0.1:8300/signal'}
    capture.dispatch('start', body)
    monkeypatch.setenv('FLOCK_RECORDING_REALM', second_realm)
    assert recording.dispatch('claim', worker) is None
    monkeypatch.setenv('FLOCK_RECORDING_REALM', 'bad realm!')
    with pytest.raises(ValueError, match='invalid_recording_realm'):
        recording._realm()
    monkeypatch.setenv('FLOCK_RECORDING_REALM', first_realm)
    assert recording.dispatch('claim', worker)['capture'] == body['run']


def test_default_allowance_holds_a_whole_capture_at_the_encoder_peak():
    from pathlib import Path

    from flock_control.processing import recording

    worker = Path(__file__).resolve().parents[4] / 'workers' / 'recording'
    media, renderer = ((worker / name).read_text() for name in ('media.ts', 'renderer.ts'))
    assert "'-maxrate','650k'" in media and "'-b:a','64k'" in media
    assert 'BUDGET_BYTES_PER_MS=(650_000+64_000)/8000;' in renderer
    assert 'BUDGET_HEADROOM_BYTES=64*1024**2;' in renderer
    assert recording.PEAK_BITS_PER_SECOND == 650_000 + 64_000
    assert recording.CAPTURE_BYTES >= recording.PEAK_BITS_PER_SECOND / 8 * capture.CAP_MS / 1000 + 64 * 1024**2
    assert 2 * recording.CAPTURE_BYTES <= recording.STORAGE_BYTES


def test_video_admission_and_fixed_outputs(session, monkeypatch, capture_storage):
    from flock_control.processing import recording

    monkeypatch.setattr(runs, 'milliseconds', lambda: 100_000)
    video = dict(video=True, transcription=False)
    body = {**session, 'outputs': video, 'recording_url': 'ws://127.0.0.1:8300/signal'}
    with pytest.raises(ControlError, match='invalid_capture_request'):
        capture.dispatch('start', {**body, 'outputs': dict(video=False, transcription=False)})
    with pytest.raises(ControlError, match='recording_capacity'):
        capture.dispatch('start', body)
    worker = dict(pool='recording', worker=uuid4().hex)
    assert recording.dispatch('claim', worker) is None
    monkeypatch.setenv('FLOCK_RECORDING_STORAGE_BYTES', '1')
    with pytest.raises(ControlError, match='recording_storage_limit'):
        capture.dispatch('start', body)
    monkeypatch.delenv('FLOCK_RECORDING_STORAGE_BYTES')
    assert capture.dispatch('start', body)['outputs'] == video
    with pytest.raises(ControlError, match='capture_conflict'):
        capture.dispatch('start', {**body, 'outputs': dict(video=True, transcription=True)})
    with pytest.raises(ControlError, match='capture_output_disabled'):
        capture.dispatch('append', body)
    assert recording.dispatch('claim', worker)['capture'] == body['run']
    capped = 100_000 + capture.CAP_MS
    monkeypatch.setattr(runs, 'milliseconds', lambda: capped + 1000)
    for since in (-1, True, '4000'):
        with pytest.raises(ControlError, match='invalid_capture_request'):
            capture.dispatch('stop', {**body, 'since_stop_ms': since})
    capture.dispatch('stop', {**body, 'since_stop_ms': 4000})
    assert frappe.db.sql('select ended,stop_reason from jb_capture where id=%s', body['run']) == ((capped - 3000, 'host_stop'),)
    assert capture.dispatch('claim', {'pool': capture.POOL}) is None


def test_restart_fences_receiver_and_preserves_independent_delivery(session, monkeypatch, capture_storage):
    from flock_control.processing import recording

    now = 200_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    worker = dict(pool='recording', worker=uuid4().hex)
    recording.dispatch('claim', worker)
    body = {**session, 'outputs': dict(video=True, transcription=True), 'recording_url': 'ws://127.0.0.1:8300/signal'}
    capture.dispatch('start', body)
    attempt = recording.dispatch('claim', worker)
    grant = {**attempt, 'gateway': session['gateway']}
    with pytest.raises(ControlError, match='not_found'):
        recording.dispatch('attach', {**grant, 'gateway': uuid4().hex})
    scoped = recording.dispatch('attach', {**grant, 'room': 'some-other-room'})
    assert [scoped[k] for k in ('project', 'room', 'session', 'capture')] == [
        session['project'], session['room'], session['session'], body['run'],
    ]
    with pytest.raises(ControlError, match='processing_fenced'):
        recording.dispatch('attach', grant)
    recording.dispatch('ready', attempt)
    capture.dispatch('append', {**body, 'source': uuid4().hex, 'start_ms': 0,
                                'speaker_id': 'ada', 'speaker_name': 'Ada', 'pcm': '0100' * 2400})
    now += runs.LEASE_MS + 1
    assert recording.dispatch('claim', worker) is None
    with pytest.raises(ControlError, match='processing_fenced'):
        recording.dispatch('finish', attempt)
    now += 301
    replacement = recording.dispatch('claim', worker)
    assert replacement['run'] == attempt['run']
    assert replacement['attempt'] != attempt['attempt']
    assert replacement['live'] and not replacement['collect']
    assert capture.dispatch('touch', body)['video_interrupted']

    directory = capture_storage / 'recordings' / body['run']
    directory.mkdir(parents=True)
    source = directory / 'source.webm'
    source.write_bytes(b'committed source')
    artifact_path = directory / (replacement['attempt'] + '.mp4')
    artifact_path.write_bytes(b'worker-validated artifact')
    finish = {**replacement, 'duration_ms': 2100, 'gaps': [{'start_ms': 2100, 'end_ms': 3301}]}
    assert recording.dispatch('finish', finish) == {'state': 'partial'}
    assert recording.dispatch('finish', finish) == {'state': 'partial'}

    scope = {'capture': body['run']}
    with pytest.raises(ControlError, match='not_found'):
        capture.application('artifact', session['project'], scope)
    with pytest.raises(ControlError, match='not_found'):
        recording.application('artifact', uuid4().hex, scope)
    with pytest.raises(ControlError, match='not_found'):
        recording.application('delete', session['project'], scope)
    recording.dispatch('maintain', {})
    assert source.exists()
    assert recording.application('artifact', session['project'], scope)['duration_ms'] == 2100
    recording.application('ack', session['project'], scope)
    recording.dispatch('maintain', {})
    assert not source.exists() and artifact_path.exists()

    capture.dispatch('stop', body)
    job = capture.dispatch('claim', {'pool': capture.POOL})
    segment = job['work']['sources'][0]
    capture.dispatch('checkpoint', {**job, 'source': segment['source_id'], 'text': 'Good morning.'})
    assert capture.dispatch('finish', job)['state'] == 'complete'
    recording.application('delete', session['project'], scope)
    recording.dispatch('maintain', {})
    assert not artifact_path.exists()
    assert 'Good morning.' in capture.application('artifact', session['project'], scope)['text']


def test_capture_actions_require_host_or_cohost_role(session):
    import json
    import frappe
    from flock_control.authority import grants

    project, room = session['project'], session['room']
    def issued_actions(subject, role):
        grants.issue(project, dict(room=room, subject=subject, role=role,
                                   actions=['publish_audio', 'subscribe', 'capture_video', 'capture_transcription']))
        return json.loads(frappe.db.get_value('Grant', {'project': project, 'subject': subject}, 'actions', order_by='creation desc'))
    for role in ('host', 'cohost'):
        assert {'capture_video', 'capture_transcription'} <= set(issued_actions(f'{role}-1', role))
    for role in ('member', 'guest'):
        assert not ({'capture_video', 'capture_transcription'} & set(issued_actions(f'{role}-1', role)))
    assert not ({'capture_video', 'capture_transcription'} & set(issued_actions('member-1', 'cohost')))


def test_recording_gateway_url_validation(session, monkeypatch, capture_storage):
    from flock_control.processing import recording

    monkeypatch.setattr(runs, 'milliseconds', lambda: 300_000)
    recording.dispatch('claim', dict(pool='recording', worker=uuid4().hex))
    video = dict(video=True, transcription=False)
    for bad_url in (
        'ws://sfu.example.com/signal',
        'ws://sfu.example.com:8300/signal',
        'ws://127.0.0.1/signal',
        'ws://127.0.0.1:0/signal',
        'wss://sfu.example.com:0/signal',
        'wss://@sfu.example.com/signal',
        'wss://user:pass@sfu.example.com/signal',
        'wss://sfu.example.com/signal?token=1',
        'wss://sfu.example.com/signal#frag',
        'wss://sfu.example.com/other',
        'wss:///signal',
    ):
        with pytest.raises(ControlError, match='invalid_recording_gateway'):
            capture.dispatch('start', {**session, 'run': uuid4().hex, 'outputs': video, 'recording_url': bad_url})
    started = capture.dispatch('start', {**session, 'outputs': video, 'recording_url': 'wss://sfu.example.com/signal'})
    assert started['outputs'] == video


def test_heartbeat_refreshes_worker_seen_past_ttl(session, monkeypatch, capture_storage):
    from flock_control.processing import recording

    now = 400_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    worker = dict(pool='recording', worker=uuid4().hex)
    recording.dispatch('claim', worker)
    body = {**session, 'outputs': dict(video=True, transcription=False), 'recording_url': 'ws://127.0.0.1:8300/signal'}
    capture.dispatch('start', body)
    attempt = recording.dispatch('claim', worker)
    for _ in range(3):
        now += runs.LEASE_MS - 500
        heartbeat = recording.dispatch('heartbeat', {**attempt, 'worker': worker['worker']})
        assert heartbeat['remaining_ms'] == runs.LEASE_MS
    assert now > 400_000 + recording.WORKER_TTL
    assert recording.dispatch('maintain', {})['healthy_workers'] == 1


def test_captured_heartbeat_frees_capture_slot_and_bounds_finalizing(session, monkeypatch, capture_storage):
    import frappe
    from flock_control.authority import sessions
    from flock_control.processing import recording

    now = 500_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    monkeypatch.setenv('FLOCK_RECORDING_CAPACITY', '1')
    monkeypatch.setenv('FLOCK_RECORDING_STORAGE_BYTES', str(4 * 1024**2))
    frappe.db.set_value('Project', session['project'], 'max_concurrent_recordings', 1)
    worker = dict(pool='recording', worker=uuid4().hex)
    recording.dispatch('claim', worker)

    first = {**session, 'outputs': dict(video=True, transcription=False), 'recording_url': 'ws://127.0.0.1:8300/signal'}
    capture.dispatch('start', first)
    attempt = recording.dispatch('claim', worker)

    second_session = sessions.ensure(session['project'], dict(room='room-2', operation_id='ensure-2'))['session']
    second = {**first, 'room': 'room-2', 'session': second_session, 'run': uuid4().hex}
    with pytest.raises(ControlError, match='recording_capacity'):
        capture.dispatch('start', second)

    now += 1000
    hb = recording.dispatch('heartbeat', {**attempt, 'worker': worker['worker'], 'captured': True})
    assert not hb['collect']
    captured_at = frappe.db.sql('select captured_at from jb_recording where run=%s', attempt['run'])[0][0]
    assert captured_at == now

    monkeypatch.setenv('FLOCK_RECORDING_MAX_FINALIZING', '1')
    with pytest.raises(ControlError, match='recording_capacity'):
        capture.dispatch('start', second)
    monkeypatch.setenv('FLOCK_RECORDING_MAX_FINALIZING', '2')

    monkeypatch.setenv('FLOCK_RECORDING_STORAGE_BYTES', str(4 * 1024**2 - 1))
    with pytest.raises(ControlError, match='recording_storage_limit'):
        capture.dispatch('start', second)
    monkeypatch.setenv('FLOCK_RECORDING_STORAGE_BYTES', str(4 * 1024**2))

    assert capture.dispatch('start', second)['outputs']['video'] is True


def test_recorder_sees_only_its_sessions_newest_content_share(session, monkeypatch, capture_storage):
    from flock_control.processing import recording

    worker = dict(pool='recording', worker=uuid4().hex)
    recording.dispatch('claim', worker)
    capture.dispatch('start', {**session, 'outputs': dict(video=True, transcription=False), 'recording_url': 'ws://127.0.0.1:8300/signal'})
    grant = {**recording.dispatch('claim', worker), 'gateway': session['gateway']}
    card = dict(title='Plan', sharer_name='Ana', kind='document')

    def tell(sequence, share, project=session['project']):
        return recording.application('content-share', project, dict(session=session['session'], sequence=sequence, share=share))

    tell(5, card)
    assert recording.dispatch('attach', grant)['content_share'] == card
    tell(4, None)
    assert recording.dispatch('verify', grant)['content_share'] == card
    with monkeypatch.context() as broken:
        broken.setattr(Pipeline, 'execute', Mock(side_effect=RedisConnectionError))
        with pytest.raises(ControlError, match='control_unavailable'):
            tell(6, None)
    renamed = dict(card, title='Plan 2')
    tell(5, renamed)
    assert recording.dispatch('verify', grant)['content_share'] == renamed
    tell(6, None)
    assert recording.dispatch('verify', grant)['content_share'] is None
    with pytest.raises(ControlError, match='not_found'):
        tell(7, card, project='someone-else')
    frappe.cache.delete_value('content_share:' + session['session'])
    tell(5, card)
    assert recording.dispatch('verify', grant)['content_share'] is None
    with monkeypatch.context() as broken:
        broken.setattr(frappe.cache, 'get', Mock(side_effect=RedisTimeout))
        with pytest.raises(ControlError, match='control_unavailable'):
            tell(5, card)
    assert recording.dispatch('verify', grant)['content_share'] is None
    for body in (None, [], dict(session=session['session'], sequence=9), dict(session=session['session'], sequence=9, share=None, link='x')):
        with pytest.raises(ControlError, match='invalid_content_share'):
            recording.application('content-share', session['project'], body)
    for bad in (dict(card, title='x' * 201), dict(card, kind='video'), dict(card, link='https://drive.example/secret')):
        with pytest.raises(ControlError, match='invalid_content_share'):
            tell(8, bad)


def test_a_content_share_removed_during_an_older_update_stays_removed(storm_room, monkeypatch):
    from flock_control.processing import recording

    project, room = storm_room
    connect()
    session = sessions.ensure(project, dict(room=room, operation_id='ensure'))['session']
    frappe.db.commit()
    frappe.destroy()
    card = dict(title='Plan', sharer_name='Ana', kind='document')
    older_read, newer_done = threading.Event(), threading.Event()
    read = frappe.cache.get

    def slow_first_read(key):
        value = read(key)
        if b'content_share_sequence:' in key and not older_read.is_set():
            older_read.set()
            newer_done.wait(1)
        return value

    monkeypatch.setattr(frappe.cache, 'get', slow_first_read)

    def older():
        return recording.application('content-share', project, dict(session=session, sequence=5, share=card))

    def newer():
        assert older_read.wait(10)
        recording.application('content-share', project, dict(session=session, sequence=6, share=None))
        newer_done.set()

    assert [status for status, _ in run_concurrent([older, newer])] == ['ok', 'ok']
    connect()
    try:
        assert recording._content_share(session) is None
    finally:
        frappe.destroy()


def test_audio_refused_after_a_stop_leaves_no_gap_beyond_the_capture(session, monkeypatch, capture_storage):
    import json

    from flock_control.processing import recording

    now = 400_000
    monkeypatch.setattr(runs, 'milliseconds', lambda: now)
    recording.dispatch('claim', dict(pool='recording', worker=uuid4().hex))
    body = {**session, 'outputs': dict(video=True, transcription=True), 'recording_url': 'ws://127.0.0.1:8300/signal'}
    capture.dispatch('start', body)
    now += 6000
    monkeypatch.setenv('FLOCK_TRANSCRIPTION_MIN_FREE_BYTES', str(1 << 60))
    capture.dispatch('append', {**body, 'source': uuid4().hex, 'start_ms': 1000, 'speaker_id': 'ada',
                                'speaker_name': 'Ada', 'pcm': '0100' * 2400, 'since_stop_ms': 4000})
    gaps = json.loads(frappe.db.sql('select gaps from jb_capture where id=%s', body['run'])[0][0])
    assert gaps == [dict(start_ms=1000, end_ms=2000, reason='storage_limit')]
