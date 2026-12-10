from datetime import datetime, timedelta, UTC
import json
import os
from uuid import uuid4

import frappe
import pytest

from flock_control import provisioning
from flock_control.authority import enforcement, grants, sessions, webhooks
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


def _lease_room(project, room, generation=None):
    generation = generation or 'gen-' + uuid4().hex[:8]
    ensured = sessions.ensure(project, dict(room=room, operation_id='ensure-' + uuid4().hex[:8]))
    enforcement.lease(dict(
        project=project,
        session=ensured['session'],
        generation=generation,
        node_id='node-1',
        worker_id='worker-1',
    ))
    return ensured['session'], generation


def _admit_peer(project, room, subject, generation, *, endpoint=None, turn_requested=True):
    issued = grants.issue(project, dict(
        room=room,
        subject=subject,
        endpoint=endpoint or subject,
        ttl=300,
    ))
    return grants.admit(dict(
        token=issued['token'],
        project=project,
        room=room,
        protocol=1,
        generation=generation,
        operation_id='admit-' + uuid4().hex[:8],
        turn_requested=turn_requested,
    ))


def _record_usage_ms(project, session_id, connection_id, generation, ms):
    now = datetime.now(UTC).replace(tzinfo=None)
    period = now.strftime('%Y-%m')
    gid = digest([project, 'src-' + uuid4().hex[:8], 'boot-1', generation, 'duration'])
    insert(
        'Usage Generation',
        gid,
        project=project,
        session=session_id,
        connection=connection_id,
        source_id='src-' + uuid4().hex[:8],
        boot_id='boot-1',
        execution_generation=generation,
        leg_type='duration',
    )
    entry_id = digest([gid, '1'])
    insert(
        'Usage Ledger Entry',
        entry_id,
        project=project,
        session=session_id,
        connection=connection_id,
        leg_type='duration',
        execution_generation=generation,
        usage_generation=gid,
        sequence='1',
        quantity=str(ms),
        cumulative=str(ms),
        unit='connected_milliseconds',
        window_start=now - timedelta(seconds=1),
        window_end=now,
        period=period,
        disposition='measured',
        reason='',
    )


def test_room_participant_limit_refuses_new_joins_and_preserves_running_calls(control_site):
    project = _make_project('roomlim')
    frappe.db.set_value('Project', project, 'max_room_participants', 2)
    room_a, room_b = 'room-a-' + uuid4().hex[:6], 'room-b-' + uuid4().hex[:6]
    _, gen_a = _lease_room(project, room_a)
    _, gen_b = _lease_room(project, room_b)

    first = _admit_peer(project, room_a, 'alice', gen_a)
    _admit_peer(project, room_a, 'bob', gen_a)

    with pytest.raises(ControlError, match='project_room_limit'):
        _admit_peer(project, room_a, 'carol', gen_a)

    other_room = _admit_peer(project, room_b, 'carol', gen_b)
    assert other_room['subject'] == 'carol'

    renewal_grant = grants.issue(project, dict(room=room_a, subject='alice', endpoint='alice', ttl=300))
    renewed = grants.consume(dict(
        token=renewal_grant['token'],
        project=project,
        room=room_a,
        protocol=1,
        renew_connection=first['connection'],
        operation_id='renew-' + uuid4().hex[:8],
    ))
    assert renewed['connection'] == first['connection']

    grants.release(dict(project=project, connection=first['connection'], operation_id='rel-' + uuid4().hex[:8]))
    admitted_after_leave = _admit_peer(project, room_a, 'carol', gen_a)
    assert admitted_after_leave['subject'] == 'carol'


def test_concurrent_connection_limit_spans_rooms_and_preserves_running_calls(control_site):
    project_a = _make_project('conn-a')
    project_b = _make_project('conn-b')
    frappe.db.set_value('Project', project_a, 'max_concurrent_connections', 2)
    _, gen_a1 = _lease_room(project_a, 'room-1')
    _, gen_a2 = _lease_room(project_a, 'room-2')
    _, gen_b1 = _lease_room(project_b, 'room-1')

    first = _admit_peer(project_a, 'room-1', 'u1', gen_a1)
    _admit_peer(project_a, 'room-2', 'u2', gen_a2)

    with pytest.raises(ControlError, match='project_connection_limit'):
        _admit_peer(project_a, 'room-2', 'u3', gen_a2)

    other_project = _admit_peer(project_b, 'room-1', 'u1', gen_b1)
    assert other_project['project'] == project_b

    renewal_grant = grants.issue(project_a, dict(room='room-1', subject='u1', endpoint='u1', ttl=300))
    renewed = grants.consume(dict(
        token=renewal_grant['token'],
        project=project_a,
        room='room-1',
        protocol=1,
        renew_connection=first['connection'],
        operation_id='renew-' + uuid4().hex[:8],
    ))
    assert renewed['connection'] == first['connection']


def test_turn_allocation_limit_refuses_new_turn_joins_only(control_site):
    project = _make_project('turnlim')
    frappe.db.set_value('Project', project, 'max_turn_allocations', 1)
    _, gen = _lease_room(project, 'room-turn')

    first = _admit_peer(project, 'room-turn', 'u1', gen, turn_requested=True)
    assert first['turn_allocated'] is True

    with pytest.raises(ControlError, match='project_turn_limit'):
        _admit_peer(project, 'room-turn', 'u2', gen, turn_requested=True)

    direct_peer = _admit_peer(project, 'room-turn', 'u3', gen, turn_requested=False)
    assert direct_peer['subject'] == 'u3'
    assert direct_peer['turn_allocated'] is False

    renewal_grant = grants.issue(project, dict(room='room-turn', subject='u1', endpoint='u1', ttl=300))
    renewed = grants.consume(dict(
        token=renewal_grant['token'],
        project=project,
        room='room-turn',
        protocol=1,
        renew_connection=first['connection'],
        operation_id='renew-' + uuid4().hex[:8],
    ))
    assert renewed['connection'] == first['connection']
    assert renewed['turn_allocated'] is True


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

    project_a = _make_project('reca')
    project_b = _make_project('recb')
    frappe.db.set_value('Project', project_a, 'max_concurrent_recordings', 1)

    sess_a1, _ = _lease_room(project_a, 'rec-room-1')
    sess_a2, _ = _lease_room(project_a, 'rec-room-2')
    sess_b1, _ = _lease_room(project_b, 'rec-room-1')

    common = dict(
        gateway=uuid4().hex,
        outputs=dict(video=True, transcription=False),
        recording_url='ws://127.0.0.1:8300/signal',
        title='standup',
    )
    first_run = uuid4().hex
    started = capture.dispatch('start', dict(
        **common,
        run=first_run,
        project=project_a,
        room='rec-room-1',
        session=sess_a1,
    ))
    assert started['outputs']['video'] is True

    with pytest.raises(ControlError, match='project_recording_limit'):
        capture.dispatch('start', dict(
            **common,
            run=uuid4().hex,
            project=project_a,
            room='rec-room-2',
            session=sess_a2,
        ))

    other = capture.dispatch('start', dict(
        **common,
        run=uuid4().hex,
        project=project_b,
        room='rec-room-1',
        session=sess_b1,
    ))
    assert other['outputs']['video'] is True


def test_budget_alert_fires_at_threshold_and_cap_stops_new_joins_without_cutting_running_calls(control_site):
    project = _make_project('budget')
    frappe.db.set_value('Project', project, dict(monthly_budget_minutes=100, budget_alert_percent=80))
    webhooks.configure(project, dict(url='https://example.invalid/flock-hook', secret='s' * 40))

    session_id, gen = _lease_room(project, 'room-budget')
    first = _admit_peer(project, 'room-budget', 'u1', gen)

    _record_usage_ms(project, session_id, first['connection'], gen, 50 * 60_000)
    _admit_peer(project, 'room-budget', 'u2', gen)
    events_at_50 = [
        json.loads(e['body'])
        for e in webhooks.claim({})['events']
        if json.loads(e['body'])['project'] == project and json.loads(e['body'])['type'] == 'project_budget_alert'
    ]
    assert events_at_50 == []

    _record_usage_ms(project, session_id, first['connection'], gen, 30 * 60_000)
    _admit_peer(project, 'room-budget', 'u3', gen)
    claimed = [
        e for e in webhooks.claim({})['events']
        if json.loads(e['body'])['project'] == project and json.loads(e['body'])['type'] == 'project_budget_alert'
    ]
    assert len(claimed) == 1
    body = json.loads(claimed[0]['body'])
    assert body['used_minutes'] == 80
    assert body['limit_minutes'] == 100
    assert body['alert_percent'] == 80
    assert body['percent_used'] == 80
    assert body['milestone'] == 'threshold'
    assert body['exceeded'] is False
    webhooks.ack(dict(id=claimed[0]['id'], token=claimed[0]['token'], ok=True))

    _admit_peer(project, 'room-budget', 'u4', gen)
    duplicate_alerts = [
        e for e in webhooks.claim({})['events']
        if json.loads(e['body'])['project'] == project and json.loads(e['body'])['type'] == 'project_budget_alert'
    ]
    assert duplicate_alerts == []

    _record_usage_ms(project, session_id, first['connection'], gen, 40 * 60_000)
    with pytest.raises(ControlError, match='project_budget_exceeded'):
        _admit_peer(project, 'room-budget', 'u5', gen)

    exceeded_events = [
        e for e in webhooks.claim({})['events']
        if json.loads(e['body'])['project'] == project and json.loads(e['body'])['type'] == 'project_budget_alert'
    ]
    assert len(exceeded_events) == 1
    exceeded_body = json.loads(exceeded_events[0]['body'])
    assert exceeded_body['milestone'] == 'exceeded'
    assert exceeded_body['exceeded'] is True
    assert exceeded_body['percent_used'] == 120
    webhooks.ack(dict(id=exceeded_events[0]['id'], token=exceeded_events[0]['token'], ok=True))

    renewal_grant = grants.issue(project, dict(room='room-budget', subject='u1', endpoint='u1', ttl=300))
    renewed = grants.consume(dict(
        token=renewal_grant['token'],
        project=project,
        room='room-budget',
        protocol=1,
        renew_connection=first['connection'],
        operation_id='renew-' + uuid4().hex[:8],
    ))
    assert renewed['connection'] == first['connection']

    grants.release(dict(project=project, connection=first['connection'], operation_id='rel-' + uuid4().hex[:8]))
    recovered = _admit_peer(project, 'room-budget', 'u1', gen)
    assert recovered['subject'] == 'u1'


def test_budget_sweep_emits_threshold_and_exceeded_without_joins(control_site):
    project = _make_project('sweep')
    frappe.db.set_value('Project', project, dict(monthly_budget_minutes=10, budget_alert_percent=80))
    webhooks.configure(project, dict(url='https://example.invalid/flock-sweep', secret='s' * 40))

    session_id, gen = _lease_room(project, 'room-sweep')
    first = _admit_peer(project, 'room-sweep', 'u1', gen)
    _record_usage_ms(project, session_id, first['connection'], gen, 10 * 60_000)

    first_batch = [
        e for e in webhooks.claim({})['events']
        if json.loads(e['body'])['project'] == project and json.loads(e['body'])['type'] == 'project_budget_alert'
    ]
    assert len(first_batch) == 1
    assert json.loads(first_batch[0]['body'])['milestone'] == 'threshold'
    webhooks.ack(dict(id=first_batch[0]['id'], token=first_batch[0]['token'], ok=True))

    second_batch = [
        e for e in webhooks.claim({})['events']
        if json.loads(e['body'])['project'] == project and json.loads(e['body'])['type'] == 'project_budget_alert'
    ]
    assert len(second_batch) == 1
    assert json.loads(second_batch[0]['body'])['milestone'] == 'exceeded'
    assert json.loads(second_batch[0]['body'])['exceeded'] is True
    webhooks.ack(dict(id=second_batch[0]['id'], token=second_batch[0]['token'], ok=True))


def test_provisioning_set_limits_and_describe(control_site):
    identity = dict(site_uuid=str(uuid4()), environment='production')
    created = provisioning.issue(
        **identity,
        operation_id='init-' + uuid4().hex[:8],
        identity_confirmed=True,
        hostname='limits.example.com',
        label='Limits Test',
    )
    updated = provisioning.set_limits(
        **identity,
        limits=dict(
            max_room_participants=50,
            max_concurrent_connections=500,
            max_turn_allocations=200,
            max_concurrent_recordings=5,
            monthly_budget_minutes=10_000,
            budget_alert_percent=75,
        ),
    )
    assert updated['project'] == created['project']
    assert updated['limits'] == dict(
        max_room_participants=50,
        max_concurrent_connections=500,
        max_turn_allocations=200,
        max_concurrent_recordings=5,
        monthly_budget_minutes=10_000,
        budget_alert_percent=75,
    )
    described = provisioning.describe(**identity)
    assert described['limits'] == updated['limits']

    with pytest.raises(ControlError, match='invalid_request'):
        provisioning.set_limits(**identity, limits=dict(budget_alert_percent=0))
    with pytest.raises(ControlError, match='invalid_request'):
        provisioning.set_limits(**identity, limits=dict(max_room_participants=-1))
    with pytest.raises(ControlError, match='invalid_request'):
        provisioning.set_limits(**identity, limits=dict(max_room_participants=True))
    with pytest.raises(ControlError, match='invalid_request'):
        provisioning.set_limits(**identity, limits=dict(unknown_limit=10))
