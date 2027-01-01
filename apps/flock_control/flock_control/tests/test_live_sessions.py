"""Lifecycle contract exercised against the installed MariaDB, not a fake store."""
import json
import pytest
import frappe
from .test_join_concurrency import connect, run_concurrent
from flock_control.authority import sessions, webhooks
from flock_control.authority.grants import admit, consume, issue, release
from flock_control.authority.enforcement import lease, retire, moderate
from flock_control.authority.operations import ControlError
from datetime import UTC


@pytest.mark.parametrize('action', ['admit', 'consume', 'renew', 'activate', 'lease', 'inspect',
                                    'admit_replay', 'renew_replay'])
def test_legacy_e2ee_session_refuses_media_authority(storm_room, action):
    from flock_control.authority.enforcement import activate

    project, room = storm_room
    connect()
    try:
        issued = issue(project, dict(room=room, subject='alice'))
        session = issued['session']
        owner = dict(project=project, session=session, generation='owner', node_id='n', worker_id='w')
        lease(owner)
        proof = dict(token=issued['token'], project=project, room=room, protocol=1)
        if action in ('activate', 'renew', 'renew_replay'):
            claims = consume(proof)
            attachment = dict(project=project, connection=claims['connection'], generation='owner')
            if action in ('renew', 'renew_replay'):
                activate(attachment)
                fresh = issue(project, dict(room=room, subject='alice', ttl=300))
                proof.update(token=fresh['token'], renew_connection=claims['connection'])
        if action == 'admit_replay':
            proof.update(generation='owner', operation_id='replay-admit')
            admit(proof)
        if action == 'renew_replay':
            proof['operation_id'] = 'replay-renew'
            consume(proof)
        frappe.db.set_value('Session', session, 'e2ee_required', 1)
        with pytest.raises(ControlError, match='e2ee_unsupported'):
            if action in ('admit', 'admit_replay'):
                admit({**proof, 'generation': 'owner'})
            elif action == 'activate':
                activate(attachment)
            elif action == 'lease':
                lease(owner)
            elif action == 'inspect':
                sessions.inspect_grant(proof)
            else:
                consume(proof)
    finally:
        frappe.db.rollback()
        frappe.destroy()


def test_concurrent_ensure_and_retained_receipt(storm_room):
    p, r = storm_room
    request = dict(room=r, operation_id='ensure')
    results = run_concurrent([lambda: sessions.ensure(p, request) for _ in range(4)])
    assert all(s == 'ok' for s, _ in results), results
    assert all(v == results[0][1] for _, v in results)
    connect()
    try:
        first = results[0][1]
        assert sessions.ensure(p, dict(room=r, operation_id='other')) == first
        with pytest.raises(ControlError, match='operation_conflict'):
            sessions.ensure(p, dict(room='different', operation_id='ensure'))
        sessions.end(p, dict(room=r, session=first['session'], operation_id='end'))
        second = sessions.ensure(p, dict(room=r, operation_id='next'))
        assert second['incarnation'] == 2
        assert second['session'] != first['session']
        assert sessions.ensure(p, request) == first
        assert sessions.get(p, dict(room=r)) == second
    finally:
        frappe.db.rollback(); frappe.destroy()


def test_end_waits_for_owner_proof_and_fences_old_authority(storm_room):
    p, r = storm_room
    connect()
    try:
        first = sessions.ensure(p, dict(room=r, operation_id='ensure'))
        grant = issue(p, dict(room=r, subject='alice', session=first['session']))
        owner = dict(project=p, session=first['session'], generation='owner', node_id='n', worker_id='w')
        lease(owner)
        end = dict(room=r, session=first['session'], operation_id='end')
        assert sessions.end(p, end)['status'] == 'ending'
        with pytest.raises(ControlError, match='session_ending'):
            sessions.ensure(p, dict(room=r, operation_id='too-soon'))
        with pytest.raises(ControlError, match='session_ended'):
            lease(owner)
        retire(owner)
        second = sessions.ensure(p, dict(room=r, operation_id='next'))
        assert second['incarnation'] == 2
        for action in [lambda: consume(dict(token=grant['token'], project=p, room=r, protocol=1)),
                       lambda: issue(p, dict(room=r, subject='alice', session=first['session'])),
                       lambda: lease(owner)]:
            with pytest.raises(ControlError, match=r'session_ended|project/room'):
                action()
        assert sessions.end(p, end)['session'] == first['session']
        assert sessions.get(p, dict(room=r)) == second
        moderate(p, dict(kind='ban_subject', room=r, subject='alice', operation_id='ban'))
        sessions.end(p, dict(room=r, session=second['session'], operation_id='end2'))
        sessions.ensure(p, dict(room=r, operation_id='third'))
        with pytest.raises(ControlError, match='subject_banned'):
            issue(p, dict(room=r, subject='alice'))
    finally:
        frappe.db.rollback(); frappe.destroy()

@pytest.mark.parametrize('action', ['admit', 'renew', 'ban'])
def test_end_races_authority_without_resurrection(storm_room, action):
    from flock_control.authority.enforcement import activate
    p, r = storm_room
    connect()
    first = sessions.ensure(p, dict(room=r, operation_id='ensure'))
    grant = issue(p, dict(room=r, subject='alice'))
    owner = dict(project=p, session=first['session'], generation='owner', node_id='n', worker_id='w')
    lease(owner)
    old = None
    if action == 'renew':
        old = consume(dict(token=grant['token'], project=p, room=r, protocol=1))
        activate(dict(project=p, connection=old['connection'], generation='owner'))
        grant = issue(p, dict(room=r, subject='alice'))
    frappe.db.commit(); frappe.destroy()
    def authority():
        if action == 'ban':
            return moderate(p, dict(kind='ban_subject', room=r, subject='alice', operation_id='ban'))
        if action == 'renew':
            return consume(dict(token=grant['token'], project=p, room=r, protocol=1, renew_connection=old['connection']))
        return admit(dict(token=grant['token'], project=p, room=r, protocol=1, generation='owner'))
    results = run_concurrent([
        lambda: sessions.end(p, dict(room=r, session=first['session'], operation_id='end')),
        authority])
    assert results[0][0] == 'ok', results
    if results[1][0] == 'error': assert isinstance(results[1][1], ControlError), results
    connect()
    try:
        retire(owner)
        second = sessions.ensure(p, dict(room=r, operation_id='next'))
        assert second['incarnation'] == 2
        with pytest.raises(ControlError, match='session_ended'):
            lease(owner)
        if action == 'ban':
            with pytest.raises(ControlError, match='subject_banned'):
                issue(p, dict(room=r, subject='alice', session=second['session']))
    finally:
        frappe.db.rollback(); frappe.destroy()

def test_legacy_adoption_expiry_margin_and_meter_scope(storm_room):
    from datetime import datetime
    import time
    from flock_control.authority.enforcement import activate
    from flock_control.metering import ledger
    from flock_control.authority.operations import digest
    p, r = storm_room
    connect()
    try:
        legacy = issue(p, dict(room=r, subject='alice'))
        first = sessions.ensure(p, dict(room=r, operation_id='adopt'))
        assert first['session'] == legacy['session'] and first['incarnation'] == 1
        def attach(grant, generation):
            c = consume(dict(token=grant['token'], project=p, room=r, protocol=1))
            lease(dict(project=p, session=c['session'], generation=generation, node_id='n', worker_id='w'))
            activate(dict(project=p, connection=c['connection'], generation=generation))
            stamp = str(datetime.now(UTC).replace(tzinfo=None, microsecond=0))
            return dict(project=p, connection=c['connection'], execution_generation=generation,
                        source_id='transport', boot_id='boot', leg_type='direct', sequence='1',
                        cumulative='100', window_start=stamp, window_end=stamp)
        old_sample = attach(legacy, 'owner')
        ledger.accept(old_sample)
        sessions.end(p, dict(room=r, session=first['session'], operation_id='end'))
        assignment = digest([p, first['session'], 'owner'])
        frappe.db.set_value('Execution Assignment', assignment, 'lease_expires_at',
                            datetime.fromtimestamp(time.time()-1, UTC).replace(tzinfo=None))
        with pytest.raises(ControlError, match='session_ending'):
            sessions.ensure(p, dict(room=r, operation_id='early'))
        frappe.db.set_value('Execution Assignment', assignment, 'lease_expires_at', '2000-01-01 00:00:00')
        second = sessions.ensure(p, dict(room=r, operation_id='next'))
        fresh = issue(p, dict(room=r, subject='alice', session=second['session'], incarnation=2))
        new_sample = attach(fresh, 'owner2')
        ledger.accept({**new_sample, 'cumulative':'250'})
        ledger.accept({**old_sample, 'sequence':'2', 'cumulative':'150'})
        assert ledger.evidence(dict(project=p, session=first['session']))['direct'] == '150'
        assert ledger.evidence(dict(project=p, session=second['session']))['direct'] == '250'
        with pytest.raises(ControlError, match='session_required'):
            issue(p, dict(room=r, subject='bob'))
    finally:
        frappe.db.rollback(); frappe.destroy()

def test_pending_delivery_selects_live_incarnation_before_batch_limit(storm_room):
    from flock_control.authority.enforcement import pending
    p, r = storm_room
    connect()
    try:
        first = sessions.ensure(p, dict(room=r, operation_id='ensure'))
        for i in range(101):
            moderate(p, dict(kind='spotlight', room=r, subject=None, operation_id=f'old{i}'))
        sessions.end(p, dict(room=r, session=first['session'], operation_id='end'))
        second = sessions.ensure(p, dict(room=r, operation_id='next'))
        moderate(p, dict(kind='spotlight', room=r, session=second['session'], subject=None, operation_id='new'))
        rows = pending(dict(sessions=[dict(project=p, room=r, session=second['session'])]))
        assert len(rows) == 1 and rows[0]['payload']['session'] == second['session']
    finally:
        frappe.db.rollback(); frappe.destroy()


def test_idle_retirement_preserves_fresh_grants_and_requires_execution_stop(storm_room, monkeypatch):
    project, room = storm_room
    clock = sessions.time.time()
    monkeypatch.setattr(sessions.time, 'time', lambda: clock)
    connect()
    try:
        first = sessions.ensure(project, dict(room=room, operation_id='ensure'))
        read = dict(room=room, retire_idle=True)
        grant = issue(project, dict(room=room, subject='alice', ttl=10))
        owner = dict(project=project, session=first['session'], generation='owner', node_id='n', worker_id='w')
        lease(owner)
        clock += 25
        assert sessions.get(project, read)['status'] == 'active'
        clock += 60
        lease(owner)
        assert sessions.get(project, read)['status'] == 'active'
        retire(owner)
        assert sessions.get(project, dict(room=room))['status'] == 'active'
        assert sessions.get(project, read)['status'] == 'ended'
        assert sessions.ensure(project, dict(room=room, operation_id='next'))['incarnation'] == 2
        with pytest.raises(ControlError):
            consume(dict(token=grant['token'], project=project, room=room, protocol=1))
    finally:
        frappe.db.rollback()
        frappe.destroy()


GRACE = sessions.IDLE_GRACE_SECONDS


class Sweep:
    """Webhook housekeeping over one room, with a clock the test moves."""
    def __init__(self, project, room, monkeypatch):
        from flock_control.authority.operations import digest
        self.project, self.room, self.monkeypatch = project, room, monkeypatch
        self.cursor = digest([project, room])[:-1]
        self.clock = sessions.time.time()
        monkeypatch.setattr(sessions.time, 'time', lambda: self.clock)
        monkeypatch.setattr(webhooks, 'IDLE_SWEEP_LIMIT', 1)

    def after(self, seconds):
        self.clock += seconds
        self.monkeypatch.setattr(webhooks, '_idle_cursor', self.cursor)
        webhooks.claim({})
        return sessions.get(self.project, dict(room=self.room))['status']

    def payloads(self):
        rows = frappe.get_all('Webhook Event', filters=dict(project=self.project), pluck='payload', order_by='sequence')
        return [json.loads(row) for row in rows]

    def events(self):
        return [(event['type'], event.get('incarnation')) for event in self.payloads()]


@pytest.fixture
def sweep(storm_room, monkeypatch):
    connect()
    webhooks.configure(storm_room[0], dict(url='https://example.invalid/hook', secret='s' * 40))
    yield Sweep(*storm_room, monkeypatch)
    frappe.db.rollback()
    frappe.destroy()


def enter(project, room, generation, **selected):
    grant = issue(project, dict(room=room, subject='alice', **selected))
    owner = dict(project=project, session=grant['session'], generation=generation, node_id='n', worker_id='w')
    lease(owner)
    admit(dict(token=grant['token'], project=project, room=room, protocol=1, generation=generation))
    intent = frappe.db.get_value('Connection Intent', dict(project=project, generation=generation))
    return owner, dict(project=project, connection=intent)


def test_empty_session_ends_by_itself_once_per_incarnation(sweep):
    project, room = sweep.project, sweep.room
    for incarnation in (1, 2):
        first = sessions.ensure(project, dict(room=room, operation_id=f'ensure{incarnation}'))
        owner, connection = enter(project, room, f'g{incarnation}', session=first['session'])
        assert sweep.after(GRACE / 2) == 'active'
        release(connection)
        assert sweep.after(1) == 'active'
        assert frappe.db.get_value('Session', first['session'], 'idle_since') is None
        retire(owner)
        assert sweep.after(1) == 'active'
        assert sweep.after(GRACE - 1) == 'active'
        assert sweep.after(1) == 'ended'
        assert sweep.after(GRACE) == 'ended'
        assert sessions.get(project, dict(room=room, retire_idle=True))['status'] == 'ended'
        sessions.end(project, dict(room=room, session=first['session'], operation_id=f'end{incarnation}'))
    expected = ['room_started', 'participant_joined', 'participant_left', 'room_ended']
    assert [kind for kind, _ in sweep.events()] == expected * 2
    assert [event for event in sweep.events() if event[0] == 'room_ended'] == [('room_ended', 1), ('room_ended', 2)]


def test_session_nobody_joined_ends_after_the_grace(sweep):
    sessions.ensure(sweep.project, dict(room=sweep.room, operation_id='ensure'))
    assert sweep.after(0) == 'active'
    assert sweep.after(GRACE - 1) == 'active'
    assert sweep.after(1) == 'ended'
    assert sweep.events() == [('room_started', 1), ('room_ended', 1)]


def test_session_ends_without_a_webhook(sweep):
    webhooks.configure(sweep.project, dict(url=None))
    sessions.ensure(sweep.project, dict(room=sweep.room, operation_id='ensure'))
    sweep.after(0)
    assert sweep.after(GRACE) == 'ended'
    assert sweep.events() == []


def test_unspent_grant_holds_an_empty_session_until_it_expires(sweep):
    issue(sweep.project, dict(room=sweep.room, subject='alice', ttl=300))
    assert sweep.after(299) == 'active'
    assert sweep.after(2) == 'active'
    assert sweep.after(GRACE - 1) == 'active'
    assert sweep.after(1) == 'ended'


@pytest.mark.parametrize('action', ['ensure', 'grant', 'join'])
def test_returning_restarts_the_grace(sweep, action):
    project, room = sweep.project, sweep.room
    sessions.ensure(project, dict(room=room, operation_id='ensure'))
    sweep.after(0)
    assert sweep.after(GRACE - 1) == 'active'
    if action == 'ensure':
        sessions.ensure(project, dict(room=room, operation_id='again'))
    elif action == 'grant':
        issue(project, dict(room=room, subject='alice', ttl=1))
    else:
        owner, connection = enter(project, room, 'g1')
        release(connection)
        retire(owner)
    assert sweep.after(2) == 'active'
    assert sweep.after(GRACE - 1) == 'active'
    assert sweep.after(1) == 'ended'


def test_renewed_call_outlives_its_first_grant(sweep):
    owner, connection = enter(sweep.project, sweep.room, 'g1')
    for _ in range(10):
        assert sweep.after(50) == 'active'
        lease(owner)
    fresh = issue(sweep.project, dict(room=sweep.room, subject='alice'))
    frappe.db.set_value('Connection Intent', connection['connection'], 'expires_at', '2999-01-01 00:00:00')
    consume(dict(token=fresh['token'], project=sweep.project, room=sweep.room, protocol=1, renew_connection=connection['connection']))
    assert sweep.after(1) == 'active'
    assert frappe.db.get_value('Session', owner['session'], 'idle_since') is None
    release(connection)
    joined, left = [e for e in sweep.payloads() if e['type'].startswith('participant_')]
    assert joined['connection'] == left['connection'] == connection['connection']


def test_crashed_gateway_session_ends_after_its_lease(sweep):
    _, connection = enter(sweep.project, sweep.room, 'g1')
    lease_seconds, skew = sessions.lease_settings()
    assert sweep.after(lease_seconds + skew - 1) == 'active'
    assert frappe.db.get_value('Session', dict(project=sweep.project), 'idle_since') is None
    assert sweep.after(2) == 'active'
    assert sweep.events()[-1][0] == 'participant_left'
    assert sweep.after(GRACE) == 'ended'
    release(connection)
    assert [kind for kind, _ in sweep.events()] == ['room_started', 'participant_joined', 'participant_left', 'room_ended']
    assert frappe.db.get_value('Connection Intent', connection['connection'], 'status') == 'revoked'


def test_inconsistent_room_does_not_stop_webhook_delivery(sweep):
    first = sessions.ensure(sweep.project, dict(room=sweep.room, operation_id='ensure'))
    sessions.create(sweep.project, sweep.room, first)
    sweep.monkeypatch.setattr(webhooks, '_idle_cursor', sweep.cursor)
    assert 'events' in webhooks.claim({})
    assert frappe.db.count('Session', dict(project=sweep.project, status='active')) == 2


@pytest.mark.parametrize('action', ['issue', 'admit'])
def test_idle_sweep_races_admission_without_ending_a_joined_call(storm_room, action):
    from datetime import datetime, timedelta
    project, room = storm_room
    connect()
    first = sessions.ensure(project, dict(room=room, operation_id='ensure'))
    request = dict(room=room, subject='alice')
    if action == 'admit':
        grant = issue(project, request)
    frappe.db.set_value('Session', first['session'], 'idle_since', datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=1))
    frappe.db.commit()
    frappe.destroy()

    def sweep_room():
        sessions.room_lock(project, room)
        sessions.sweep_idle(project, room)

    def arrive():
        if action == 'issue':
            return issue(project, request)
        lease(dict(project=project, session=first['session'], generation='owner', node_id='n', worker_id='w'))
        return admit(dict(token=grant['token'], project=project, room=room, protocol=1, generation='owner'))

    swept, arrived = run_concurrent([sweep_room, arrive])
    assert swept[0] == 'ok', swept
    connect()
    try:
        status = sessions.get(project, dict(room=room))['status']
        if action == 'admit':
            assert arrived[0] == 'ok', arrived
        assert status == ('active' if arrived[0] == 'ok' else 'ended'), (status, arrived)
        if arrived[0] == 'error':
            assert arrived[1].code == 'session_ended', arrived
    finally:
        frappe.db.rollback()
        frappe.destroy()
