"""Placement contract: one node owns a Session until its leases have ended."""
import uuid
from datetime import UTC, datetime, timedelta

import frappe
import pytest

from flock_control.authority import nodes
from flock_control.authority.enforcement import lease, retire
from flock_control.authority.grants import issue
from flock_control.authority.operations import ControlError

from .test_join_concurrency import connect


@pytest.fixture
def placed(storm_room, monkeypatch):
    monkeypatch.setenv('FLOCK_MEDIA_NODES', '1')
    connect()
    frappe.db.sql("update `tabMedia Node` set status='Retired'")
    yield storm_room
    frappe.db.rollback()
    frappe.destroy()


def beat(node, **values):
    return nodes.heartbeat(dict(dict(node=node, signaling_url=f'wss://{node}.example.com/signal',
                                     participants=0, workers=2, release='r1'), **values))


def grant(project, room):
    return issue(project, dict(room=room, subject='u-' + uuid.uuid4().hex[:8]))


def own(project, session, node, generation='g1', cohort='c1'):
    return lease(dict(project=project, session=session, generation=generation, node_id=node, worker_id='1',
                      shard_id='0', cohort_id=cohort, execution_protocol=2))


def silence(node):
    past = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=1)
    frappe.db.set_value('Media Node', node, 'heartbeat_at', past)


def expire(session):
    past = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=1)
    frappe.db.sql('update `tabExecution Assignment` set lease_expires_at=%s where session=%s', (past, session))


def test_grants_carry_no_url_until_placement_is_enabled(placed, monkeypatch):
    project, room = placed
    monkeypatch.delenv('FLOCK_MEDIA_NODES')
    issued = grant(project, room)
    assert 'signaling_url' not in issued
    own(project, issued['session'], 'any-host')


def test_a_call_that_started_before_placement_keeps_its_node(placed, monkeypatch):
    project, room = placed
    monkeypatch.delenv('FLOCK_MEDIA_NODES')
    session = grant(project, room)['session']
    own(project, session, 'first')
    monkeypatch.setenv('FLOCK_MEDIA_NODES', '1')
    beat('first', participants=50)
    beat('second')
    assert grant(project, room)['signaling_url'] == 'wss://first.example.com/signal'
    with pytest.raises(ControlError, match='replacement_unavailable'):
        own(project, session, 'second', generation='g2')


def test_turning_placement_off_and_on_follows_the_running_node(placed, monkeypatch):
    project, room = placed
    beat('first')
    session = grant(project, room)['session']
    monkeypatch.delenv('FLOCK_MEDIA_NODES')
    own(project, session, 'second')
    monkeypatch.setenv('FLOCK_MEDIA_NODES', '1')
    own(project, session, 'second')
    frappe.db.savepoint('before_refusal')
    with pytest.raises(ControlError, match='media_capacity'):
        grant(project, room)
    frappe.db.rollback(save_point='before_refusal')
    beat('second')
    assert frappe.db.get_value('Session', session, 'node') == 'first'
    assert {row['name']: row['live_sessions'] for row in nodes.listing() if row['name'] in ('first', 'second')} == {'first': 0, 'second': 1}
    assert grant(project, room)['signaling_url'] == 'wss://second.example.com/signal'
    own(project, session, 'second')


def test_everyone_in_a_room_gets_the_least_loaded_node(placed):
    project, room = placed
    beat('busy', participants=40)
    beat('quiet', participants=4)
    assert {grant(project, room)['signaling_url'] for _ in range(4)} == {'wss://quiet.example.com/signal'}
    beat('quiet', participants=400)
    assert grant(project, room)['signaling_url'] == 'wss://quiet.example.com/signal'


def test_load_is_relative_to_workers(placed):
    project, room = placed
    beat('small', participants=10, workers=1)
    beat('large', participants=20, workers=8)
    assert grant(project, room)['signaling_url'] == 'wss://large.example.com/signal'


def test_only_the_assigned_node_may_run_the_session(placed):
    project, room = placed
    beat('one')
    session = grant(project, room)['session']
    beat('two')
    with pytest.raises(ControlError, match='replacement_unavailable'):
        own(project, session, 'two')
    own(project, session, 'one')


def test_a_drained_node_keeps_its_running_call_but_gets_no_new_one(placed):
    project, room = placed
    beat('old')
    first = grant(project, room)
    own(project, first['session'], 'old')
    beat('new')
    nodes.set_status('old', 'Draining')
    assert beat('old') == {'status': 'Draining'}
    assert grant(project, room)['signaling_url'] == first['signaling_url']
    assert grant(project, room + '-2')['signaling_url'] == 'wss://new.example.com/signal'
    retire(dict(project=project, session=first['session'], generation='g1'))
    assert grant(project, room)['signaling_url'] == 'wss://new.example.com/signal'


def test_a_retired_node_is_never_advertised_even_while_its_lease_is_live(placed):
    project, room = placed
    beat('old')
    first = grant(project, room)
    own(project, first['session'], 'old')
    beat('new')
    nodes.set_status('old', 'Retired')
    frappe.db.savepoint('retired_refusal')
    with pytest.raises(ControlError, match='media_capacity'):
        grant(project, room)
    frappe.db.rollback(save_point='retired_refusal')
    assert grant(project, room + '-2')['signaling_url'] == 'wss://new.example.com/signal'
    retire(dict(project=project, session=first['session'], generation='g1'))
    assert grant(project, room)['signaling_url'] == 'wss://new.example.com/signal'


def test_operator_configure_caps_workers_and_allows_url_rotation(placed):
    project, room = placed
    beat('honest', participants=4, workers=4)
    beat('inflated', participants=10, workers=256)
    nodes.configure('inflated', max_workers=4, signaling_url='wss://inflated-v2.example.com/signal')
    assert beat('inflated', signaling_url='wss://inflated-v2.example.com/signal', participants=10, workers=256) == {'status': 'Active'}
    assert grant(project, room)['signaling_url'] == 'wss://honest.example.com/signal'


def test_a_silent_node_loses_the_session_only_after_its_lease(placed):
    project, room = placed
    beat('dead')
    first = grant(project, room)
    own(project, first['session'], 'dead')
    beat('alive')
    silence('dead')
    assert grant(project, room)['signaling_url'] == first['signaling_url']
    expire(first['session'])
    assert grant(project, room)['signaling_url'] == 'wss://alive.example.com/signal'
    with pytest.raises(ControlError, match='replacement_unavailable'):
        own(project, first['session'], 'dead')
    own(project, first['session'], 'alive', generation='g2', cohort='c2')


@pytest.mark.parametrize('unavailable', ['none', 'silent', 'draining', 'stopping', 'no_workers'])
def test_grants_are_refused_without_a_usable_node(placed, unavailable):
    project, room = placed
    if unavailable != 'none':
        beat('only', stopping=unavailable == 'stopping', workers=0 if unavailable == 'no_workers' else 1)
    if unavailable == 'silent':
        silence('only')
    if unavailable == 'draining':
        nodes.set_status('only', 'Draining')
    with pytest.raises(ControlError, match='media_capacity'):
        grant(project, room)


@pytest.mark.parametrize('values', [
    dict(node='bad name'), dict(node=''), dict(signaling_url='ws://public.example.com/signal'),
    dict(signaling_url='https://a.example.com'), dict(signaling_url='wss://a.example.com/other'),
    dict(signaling_url='wss://a.example.com:99999/signal'), dict(signaling_url='wss://user:pass@a.example.com/signal'),
    dict(participants=-1), dict(workers=True), dict(release=1),
])
def test_malformed_heartbeats_are_refused(placed, values):
    with pytest.raises(ControlError, match='invalid_request'):
        beat(**dict(dict(node='valid'), **values))


def test_listing_counts_running_sessions(placed):
    project, room = placed
    beat('listed', participants=3)
    own(project, grant(project, room)['session'], 'listed')
    grant(project, room + '-2')
    row = next(r for r in nodes.listing() if r['name'] == 'listed')
    assert (row['live_sessions'], row['participants'], row['status']) == (1, 3, 'Active')


def test_unknown_nodes_and_statuses_are_refused(placed):
    beat('known')
    for node, status in (('missing', 'Active'), ('known', 'Deleted')):
        with pytest.raises(ControlError, match='not_found'):
            nodes.set_status(node, status)
