from datetime import datetime, timedelta, UTC
import json
import os
from unittest import mock
from uuid import uuid4

import frappe
import pytest
from redis.exceptions import RedisError

from flock_control import provisioning
from flock_control.authority import enforcement, grants, limits, sessions, webhooks
from flock_control.authority.operations import ControlError, digest, insert
from flock_control.processing import recording, runs, transcription as capture


@pytest.fixture
def control_site():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    frappe.db.sql('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED')
    frappe.db.rollback()
    yield
    frappe.db.rollback()
    frappe.destroy()


def _make_project(prefix='lim'):
    project = f'{prefix}-{uuid4().hex[:12]}'
    insert('Project', project, status='active', resource_version=0)
    return project


def _lease_room(project, room):
    generation = 'gen-' + uuid4().hex[:8]
    ensured = sessions.ensure(project, dict(room=room, operation_id='ensure-' + uuid4().hex[:8]))
    enforcement.lease(dict(project=project, session=ensured['session'], generation=generation, node_id='node-1', worker_id='worker-1'))
    return ensured['session'], generation


def _admit(project, room, subject, generation, *, turn_requested=True):
    issued = grants.issue(project, dict(room=room, subject=subject, endpoint=subject, ttl=300))
    return grants.admit(dict(
        token=issued['token'], project=project, room=room, protocol=1,
        generation=generation, operation_id='admit-' + uuid4().hex[:8], turn_requested=turn_requested,
    ))


def _renew(project, room, subject, connection):
    issued = grants.issue(project, dict(room=room, subject=subject, endpoint=subject, ttl=300))
    return grants.consume(dict(
        token=issued['token'], project=project, room=room, protocol=1,
        renew_connection=connection, operation_id='renew-' + uuid4().hex[:8],
    ))


def _record_usage_ms(project, session_id, connection_id, generation, ms, leg_type='duration', disposition='measured', age=timedelta()):
    now = datetime.now(UTC).replace(tzinfo=None) - age
    source = 'src-' + uuid4().hex[:8]
    gid = digest([project, source, 'boot-1', generation, leg_type])
    insert('Usage Generation', gid, project=project, session=session_id, connection=connection_id,
           source_id=source, boot_id='boot-1', execution_generation=generation, leg_type=leg_type)
    insert('Usage Ledger Entry', digest([gid, '1']), project=project, session=session_id, connection=connection_id,
           leg_type=leg_type, execution_generation=generation, usage_generation=gid, sequence='1',
           quantity=str(ms), cumulative=str(ms), unit='connected_milliseconds' if leg_type == 'duration' else leg_type + '_audio_samples',
           window_start=now - timedelta(seconds=1), window_end=now, period=now.strftime('%Y-%m'),
           disposition=disposition, reason='')


def _claim_budget_alerts(project):
    return [
        (e, json.loads(e['body']))
        for e in webhooks.claim({})['events']
        if json.loads(e['body'])['project'] == project and json.loads(e['body'])['type'] == 'project_budget_alert'
    ]


def test_room_participant_limit_refuses_new_joins_and_preserves_running_calls(control_site):
    project = _make_project('roomlim')
    frappe.db.set_value('Project', project, 'max_room_participants', 2)
    room_a, room_b = 'room-a-' + uuid4().hex[:6], 'room-b-' + uuid4().hex[:6]
    _, gen_a = _lease_room(project, room_a)
    _, gen_b = _lease_room(project, room_b)

    first = _admit(project, room_a, 'alice', gen_a)
    _admit(project, room_a, 'bob', gen_a)
    with pytest.raises(ControlError, match='project_room_limit'):
        _admit(project, room_a, 'carol', gen_a)

    assert _admit(project, room_b, 'carol', gen_b)['subject'] == 'carol'
    assert _renew(project, room_a, 'alice', first['connection'])['connection'] == first['connection']

    grants.release(dict(project=project, connection=first['connection'], operation_id='rel-' + uuid4().hex[:8]))
    assert _admit(project, room_a, 'carol', gen_a)['subject'] == 'carol'


def test_concurrent_connection_limit_spans_rooms_and_preserves_running_calls(control_site):
    project_a, project_b = _make_project('conn-a'), _make_project('conn-b')
    frappe.db.set_value('Project', project_a, 'max_concurrent_connections', 2)
    _, gen_a1 = _lease_room(project_a, 'room-1')
    _, gen_a2 = _lease_room(project_a, 'room-2')
    _, gen_b1 = _lease_room(project_b, 'room-1')

    first = _admit(project_a, 'room-1', 'u1', gen_a1)
    _admit(project_a, 'room-2', 'u2', gen_a2)
    with pytest.raises(ControlError, match='project_connection_limit'):
        _admit(project_a, 'room-2', 'u3', gen_a2)

    assert _admit(project_b, 'room-1', 'u1', gen_b1)['project'] == project_b
    assert _renew(project_a, 'room-1', 'u1', first['connection'])['connection'] == first['connection']


def test_turn_allocation_limit_refuses_new_turn_joins_only(control_site):
    project = _make_project('turnlim')
    frappe.db.set_value('Project', project, 'max_turn_allocations', 1)
    _, gen = _lease_room(project, 'room-turn')

    first = _admit(project, 'room-turn', 'u1', gen, turn_requested=True)
    assert first['turn_allocated'] is True
    with pytest.raises(ControlError, match='project_turn_limit'):
        _admit(project, 'room-turn', 'u2', gen, turn_requested=True)

    direct = _admit(project, 'room-turn', 'u3', gen, turn_requested=False)
    assert direct['subject'] == 'u3' and direct['turn_allocated'] is False
    renewed = _renew(project, 'room-turn', 'u1', first['connection'])
    assert renewed['connection'] == first['connection'] and renewed['turn_allocated'] is True


def test_recording_limit_per_project_refuses_new_starts_and_isolates_projects(control_site, monkeypatch, tmp_path):
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_RECORDING_REALM', uuid4().hex)
    monkeypatch.setenv('FLOCK_RECORDING_CAPACITY', '4')
    for kind in ('RECORDING', 'TRANSCRIPTION'):
        monkeypatch.setenv(f'FLOCK_{kind}_CAPTURE_BYTES', str(1024**2))
        monkeypatch.setenv(f'FLOCK_{kind}_MIN_FREE_BYTES', '0')
    monkeypatch.setattr(runs, 'milliseconds', lambda: 500_000)
    for _ in range(4):
        recording.dispatch('claim', dict(pool='recording', worker=uuid4().hex))

    project_a, project_b = _make_project('reca'), _make_project('recb')
    frappe.db.set_value('Project', project_a, 'max_concurrent_recordings', 1)
    sess_a1, _ = _lease_room(project_a, 'rec-room-1')
    sess_a2, _ = _lease_room(project_a, 'rec-room-2')
    sess_b1, _ = _lease_room(project_b, 'rec-room-1')

    common = dict(gateway=uuid4().hex, outputs=dict(video=True, transcription=False), recording_url='ws://127.0.0.1:8300/signal', title='standup')
    assert capture.dispatch('start', dict(**common, run=uuid4().hex, project=project_a, room='rec-room-1', session=sess_a1))['outputs']['video'] is True
    with pytest.raises(ControlError, match='project_recording_limit'):
        capture.dispatch('start', dict(**common, run=uuid4().hex, project=project_a, room='rec-room-2', session=sess_a2))
    assert capture.dispatch('start', dict(**common, run=uuid4().hex, project=project_b, room='rec-room-1', session=sess_b1))['outputs']['video'] is True


def test_budget_alert_fires_at_threshold_and_cap_stops_new_joins_without_cutting_running_calls(control_site, webhooks_claimed_first):
    project = _make_project('budget')
    frappe.db.set_value('Project', project, dict(monthly_budget_minutes=100, budget_alert_percent=80))
    webhooks.configure(project, dict(url='https://example.invalid/flock-hook', secret='s' * 40))

    session_id, gen = _lease_room(project, 'room-budget')
    first = _admit(project, 'room-budget', 'u1', gen)

    _record_usage_ms(project, session_id, first['connection'], gen, 50 * 60_000)
    _admit(project, 'room-budget', 'u2', gen)
    assert _claim_budget_alerts(project) == []

    _record_usage_ms(project, session_id, first['connection'], gen, 30 * 60_000)
    _admit(project, 'room-budget', 'u3', gen)
    claimed = _claim_budget_alerts(project)
    assert len(claimed) == 1
    ev, body = claimed[0]
    assert (body['used_minutes'], body['limit_minutes'], body['alert_percent'], body['percent_used'], body['milestone'], body['exceeded']) == (80, 100, 80, 80, 'threshold', False)
    webhooks.ack(dict(id=ev['id'], token=ev['token'], ok=True))

    _admit(project, 'room-budget', 'u4', gen)
    assert _claim_budget_alerts(project) == []

    _record_usage_ms(project, session_id, first['connection'], gen, 40 * 60_000)
    with pytest.raises(ControlError, match='project_budget_exceeded'):
        _admit(project, 'room-budget', 'u5', gen)

    exceeded = _claim_budget_alerts(project)
    assert len(exceeded) == 1
    ev2, body2 = exceeded[0]
    assert (body2['milestone'], body2['exceeded'], body2['percent_used']) == ('exceeded', True, 120)
    webhooks.ack(dict(id=ev2['id'], token=ev2['token'], ok=True))

    assert _renew(project, 'room-budget', 'u1', first['connection'])['connection'] == first['connection']
    grants.release(dict(project=project, connection=first['connection'], operation_id='rel-' + uuid4().hex[:8]))
    assert _admit(project, 'room-budget', 'u1', gen)['subject'] == 'u1'


def test_budget_sweep_emits_threshold_and_exceeded_without_joins(control_site, webhooks_claimed_first):
    project = _make_project('sweep')
    frappe.db.set_value('Project', project, dict(monthly_budget_minutes=10, budget_alert_percent=80))
    webhooks.configure(project, dict(url='https://example.invalid/flock-sweep', secret='s' * 40))

    session_id, gen = _lease_room(project, 'room-sweep')
    first = _admit(project, 'room-sweep', 'u1', gen)
    _record_usage_ms(project, session_id, first['connection'], gen, 10 * 60_000)

    for expected_milestone, expected_exceeded in (('threshold', False), ('exceeded', True)):
        batch = _claim_budget_alerts(project)
        assert len(batch) == 1
        ev, body = batch[0]
        assert (body['milestone'], body['exceeded']) == (expected_milestone, expected_exceeded)
        webhooks.ack(dict(id=ev['id'], token=ev['token'], ok=True))


def test_speech_cap_stops_captions_and_refuses_transcripts_but_not_video(control_site, monkeypatch, tmp_path):
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_RECORDING_REALM', uuid4().hex)
    for kind in ('RECORDING', 'TRANSCRIPTION'):
        monkeypatch.setenv(f'FLOCK_{kind}_CAPTURE_BYTES', str(1024**2))
        monkeypatch.setenv(f'FLOCK_{kind}_MIN_FREE_BYTES', '0')
    monkeypatch.setenv('FLOCK_PROJECT_SPEECH_MINUTES', '3')
    project, other = _make_project('speech'), _make_project('speech-other')
    frappe.db.set_value('Project', project, 'monthly_speech_minutes', 2)
    minute = 24_000 * 60

    def recheck(owner):
        frappe.cache.delete_value('speech_exhausted:' + owner)

    def room(owner, name):
        session, generation = _lease_room(owner, name)
        connection = _admit(owner, name, 'u1', generation)['connection']
        scope = dict(gateway=uuid4().hex, project=owner, room=name, session=session)
        return scope, lambda leg, samples, **kw: _record_usage_ms(owner, session, connection, generation, samples, leg, **kw)

    def captions(scope):
        run = dict(scope, pool='speech-' + uuid4().hex[:8], run=uuid4().hex, url='ws://127.0.0.1:8300/processing')
        return run, runs.start(run)['state']

    def transcript(scope, **outputs):
        return dict(scope, run=uuid4().hex, title='standup', outputs=dict(dict(video=False, transcription=True), **outputs))

    first, use = room(project, 'room-1')
    second, _ = room(project, 'room-2')
    live, state = captions(first)
    assert state == 'queued'
    capturing = transcript(first)
    capture.dispatch('start', capturing)
    use('duration', 100 * minute)
    use('caption', 100 * minute, disposition='waived')
    use('caption', 100 * minute, age=timedelta(days=32))
    use('caption', minute)
    use('transcription', minute - 1)
    recheck(project)
    assert runs.touch(live)['state'] == 'queued'
    use('caption', 1)
    frappe.local.cache.clear()
    assert runs.touch(live)['state'] == 'queued'
    assert 0 < frappe.cache.ttl(frappe.cache.make_key('speech_exhausted:' + project)) <= limits.SPEECH_RECHECK_S
    with pytest.raises(ControlError, match='project_speech_limit'):
        capture.dispatch('start', transcript(second))
    recheck(project)
    with monkeypatch.context() as broken:
        for name in ('get', 'set'):
            broken.setattr(frappe.cache, name, mock.Mock(side_effect=RedisError))
        assert not limits.speech_exhausted_recently(other)
        stopped = runs.touch(live)
    assert (stopped['state'], stopped['reason']) == ('cancelled', 'speech_limit')
    with pytest.raises(ControlError, match='project_speech_limit'):
        captions(first)
    assert capture.dispatch('touch', capturing)['state'] == 'capturing'
    for _ in range(2):
        recording.dispatch('claim', dict(pool='recording', worker=uuid4().hex))
    video = dict(transcript(second, video=True, transcription=False), recording_url='ws://127.0.0.1:8300/signal')
    assert capture.dispatch('start', video)['outputs']['video'] is True

    outsider, use_other = room(other, 'room-1')
    use_other('caption', 3 * minute - 1)
    assert not limits.speech_exhausted(other)
    use_other('caption', 1)
    assert limits.speech_exhausted(other)
    frappe.db.set_value('Project', other, 'monthly_speech_minutes', limits.UNLIMITED)
    assert not limits.speech_exhausted(other)
    frappe.db.set_value('Project', other, 'monthly_speech_minutes', 0)
    for value, exhausted in (('3 # cap', True), ('4', False), ('abc', False), ('1,000', False), ('1.5', False), ('', False)):
        monkeypatch.setenv('FLOCK_PROJECT_SPEECH_MINUTES', value)
        assert limits.speech_exhausted(other) is exhausted
    monkeypatch.delenv('FLOCK_PROJECT_SPEECH_MINUTES')
    assert captions(outsider)[1] == 'queued'

    frappe.db.set_value('Project', project, 'monthly_speech_minutes', 5)
    recheck(project)
    assert captions(first)[1] == 'queued'


def test_transcripts_are_metered_by_the_audio_sent(control_site, monkeypatch, tmp_path):
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_TRANSCRIPTION_CAPTURE_BYTES', str(1024**2))
    monkeypatch.setenv('FLOCK_TRANSCRIPTION_MIN_FREE_BYTES', '0')
    project = _make_project('sent')
    session, generation = _lease_room(project, 'room')
    connection = _admit(project, 'room', 'u1', generation)['connection']
    run = dict(run=uuid4().hex, gateway=uuid4().hex, project=project, room='room', session=session)
    capture.dispatch('start', run)
    sources = [uuid4().hex for _ in range(2)]
    for index, source in enumerate(sources):
        capture.dispatch('append', dict(run, source=source, start_ms=index * 1000, speaker_id='u1', speaker_name='Ada', pcm='0010' * 24_000,
                                        binding=dict(connection=connection, generation=generation, observed=runs.milliseconds())))
    capture.dispatch('stop', dict(run, reason='host_stop'))
    job = capture.dispatch('claim', dict(pool=capture.POOL))
    done = dict(job, text='Hi', transcribed=True)
    for bad in (0, 24_001, '9', True):
        with pytest.raises(ControlError, match='invalid_capture_request'):
            capture.dispatch('checkpoint', dict(done, source=sources[0], samples=bad))
    capture.dispatch('checkpoint', dict(done, source=sources[0], samples=9_000))
    capture.dispatch('checkpoint', dict(done, source=sources[1]))
    metered = {row['source_id']: row['cumulative'] for row in capture.dispatch('usage', {}) if row['project'] == project}
    assert metered == {'transcription-' + sources[0]: '9000', 'transcription-' + sources[1]: '24000'}


def test_provisioning_set_limits_and_describe(control_site):
    identity = dict(site_uuid=str(uuid4()), environment='production')
    created = provisioning.issue(**identity, operation_id='init-' + uuid4().hex[:8], identity_confirmed=True, hostname='limits.example.com', label='Limits Test')
    expected = dict(max_room_participants=50, max_concurrent_connections=500, max_turn_allocations=200, max_concurrent_recordings=5, monthly_budget_minutes=10_000, monthly_speech_minutes=300, budget_alert_percent=75)
    updated = provisioning.set_limits(**identity, limits=expected)
    assert updated == dict(project=created['project'], limits=expected)
    assert provisioning.describe(**identity)['limits'] == expected
    assert provisioning.set_limits(**identity, limits=dict(monthly_speech_minutes=-1))['limits']['monthly_speech_minutes'] == -1
    for bad in (dict(monthly_speech_minutes=-2), dict(budget_alert_percent=0), dict(max_room_participants=-1), dict(max_room_participants=True), dict(unknown_limit=10)):
        with pytest.raises(ControlError, match='invalid_request'):
            provisioning.set_limits(**identity, limits=bad)
