"""Node secrets: a Media Node reaches only the Sessions assigned to it, and nothing else in Control."""
import io
import json
import uuid
from datetime import UTC, datetime

import frappe
import pytest

from flock_control import api
from flock_control.authority import node_access, nodes
from flock_control.authority.operations import digest

from .test_join_concurrency import connect
from .test_media_nodes import expire


@pytest.fixture
def fleet(storm_room, monkeypatch, tmp_path):
    (tmp_path / 'fleet-secret').write_text('node-access-fleet-' + '0' * 16)
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_MEDIA_NODES', '1')
    project, room = storm_room
    names = [f'{label}-{uuid.uuid4().hex[:8]}' for label in ('one', 'two')]
    connect()
    active = frappe.get_all('Media Node', filters=dict(status='Active'), pluck='name')
    frappe.db.sql("update `tabMedia Node` set status='Retired' where status='Active'")
    secrets = {name: node_access.issue_secret(name)['secret'] for name in names}
    frappe.db.commit()
    frappe.destroy()
    from flock_control.api import application

    def call(secret, action, body):
        payload, status = json.dumps(body).encode(), []
        out = application({'HTTP_AUTHORIZATION': 'Bearer ' + secret, 'HTTP_X_FLOCK_PROTOCOL': '1', 'REQUEST_METHOD': 'POST',
                           'PATH_INFO': '/internal/v1/' + action, 'CONTENT_LENGTH': str(len(payload)),
                           'wsgi.input': io.BytesIO(payload)}, lambda value, _headers: status.append(value))
        result = json.loads(b''.join(out))
        return result if status[0].startswith('200') else result['code']

    yield frappe._dict(call=call, project=project, room=room, one=names[0], two=names[1], secrets=secrets)
    connect()
    frappe.db.sql('delete from `tabMedia Node` where name in %s', (tuple(names),))
    if active:
        frappe.db.sql("update `tabMedia Node` set status='Active' where name in %s", (tuple(active),))
    frappe.db.commit()
    frappe.destroy()


def database(work):
    connect()
    try:
        result = work()
        frappe.db.commit()
        return result
    finally:
        frappe.destroy()


def beat(fleet, node, secret=None, participants=0):
    return fleet.call(secret or fleet.secrets[node], 'node-heartbeat', dict(node=node, signaling_url=f'wss://{node}.example.com/signal',
                                                                          participants=participants, workers=1, release='r'))


def grant(fleet, subject='host'):
    from flock_control.authority.grants import issue
    return database(lambda: issue(fleet.project, dict(room=fleet.room, subject=subject)))


def lease(fleet, node, session, generation, node_id=None):
    return fleet.call(fleet.secrets[node], 'lease', dict(project=fleet.project, session=session, generation=generation,
        node_id=node_id or node, worker_id='1', shard_id='0', cohort_id=generation, execution_protocol=2))


def join(fleet, node, issued, generation):
    return fleet.call(fleet.secrets[node], 'admit', dict(token=issued['token'], project=fleet.project, room=fleet.room,
        protocol=1, generation=generation, operation_id=uuid.uuid4().hex))


@pytest.fixture
def running(fleet):
    assert beat(fleet, fleet.one) == {'status': 'Active'}
    issued = grant(fleet)
    beat(fleet, fleet.two)
    assert lease(fleet, fleet.one, issued['session'], 'g1')['generation'] == 'g1'
    admitted = join(fleet, fleet.one, issued, 'g1')
    return frappe._dict(fleet, session=issued['session'], connection=admitted['connection'], token=issued['token'])


def test_a_new_node_takes_no_sessions_until_it_reports(fleet):
    from flock_control.authority.operations import ControlError
    with pytest.raises(ControlError, match='media_capacity'):
        grant(fleet)
    assert beat(fleet, fleet.one) == {'status': 'Active'}
    assert grant(fleet)['signaling_url'] == f'wss://{fleet.one}.example.com/signal'
    rows = database(nodes.listing)
    assert next(row for row in rows if row['name'] == fleet.one)['own_secret'] is True
    assert not any('secret_hash' in row for row in rows)


def test_a_replaced_or_unknown_secret_is_refused(fleet):
    old = fleet.secrets[fleet.one]
    new = database(lambda: node_access.issue_secret(fleet.one))['secret']
    assert beat(fleet, fleet.one, secret=old) == 'invalid_node_credentials'
    assert beat(fleet, fleet.one, secret=new) == {'status': 'Active'}
    for wrong in (node_access.PREFIX + '0' * 64, node_access.PREFIX, node_access.PREFIX + 'x'):
        assert beat(fleet, fleet.one, secret=wrong) == 'invalid_node_credentials'


def test_a_tern_node_gets_its_own_datum_token_and_nothing_else(fleet, monkeypatch):
    from flock_control import telemetry
    from flock_control.authority import tern_nodes
    asked = []
    monkeypatch.setattr(telemetry, '_machine_token', lambda machine: asked.append(machine) or dict(token='jwt'))
    name = f'tern-{uuid.uuid4().hex[:8]}'
    old = database(lambda: tern_nodes.issue_secret(name))['secret']
    new = database(lambda: tern_nodes.issue_secret(name))['secret']
    try:
        assert fleet.call(old, 'tern-datum-token', {}) == 'invalid_node_credentials'
        assert fleet.call(new, 'tern-datum-token', {}) == dict(token='jwt')
        assert fleet.call(new, 'tern-datum-token', dict(node='another')) == dict(token='jwt')
        assert asked == [f'tern:{name}'] * 2
        assert fleet.call(new, 'tern-datum-token', []) == 'invalid_request'
        for action in (*api._INTERNAL_ROUTES, 'recording-status', 'processing-claim', 'provisioning-describe', 'transcription-start'):
            if action != 'tern-datum-token':
                assert fleet.call(new, action, dict(node=name)) == 'node_action_denied', action
        assert fleet.call(fleet.secrets[fleet.one], 'tern-datum-token', dict(node=name)) == 'node_action_denied'
        assert database(lambda: tern_nodes.retire(name)) == dict(node=name, status='Retired')
        assert fleet.call(new, 'tern-datum-token', {}) == 'invalid_node_credentials'
        assert dict(name=name, status='Retired') in database(tern_nodes.listing)
        again = database(lambda: tern_nodes.issue_secret(name))['secret']
        assert fleet.call(again, 'tern-datum-token', {}) == dict(token='jwt')
        assert len(asked) == 3
        database(lambda: frappe.db.set_value('Tern Node', name, 'status', 'Retired'))
        assert fleet.call(again, 'tern-datum-token', {}) == 'invalid_node_credentials'
    finally:
        database(lambda: frappe.db.delete('Tern Node', dict(name=name)))


def test_node_secrets_need_placement(fleet, monkeypatch):
    assert beat(fleet, fleet.one) == {'status': 'Active'}
    monkeypatch.delenv('FLOCK_MEDIA_NODES')
    assert beat(fleet, fleet.one) == 'node_placement_disabled'


def test_a_session_without_a_node_belongs_to_none(running):
    late = grant(running, 'late')

    def forget():
        expire(running.session)
        frappe.db.set_value('Session', running.session, 'node', None)
    database(forget)
    ticket = dict(token=late['token'], project=running.project, room=running.room)
    for node in (running.one, running.two):
        assert running.call(running.secrets[node], 'inspect-grant', ticket) == 'replacement_unavailable'
        assert lease(running, node, running.session, 'g2') == 'replacement_unavailable'


def test_a_new_secret_keeps_the_nodes_status(fleet):
    beat(fleet, fleet.one)
    database(lambda: nodes.set_status(fleet.one, 'Draining'))
    fleet.secrets[fleet.one] = database(lambda: node_access.issue_secret(fleet.one))['secret']
    assert beat(fleet, fleet.one) == {'status': 'Draining'}


def test_a_node_cannot_act_as_another_node(running):
    own = running.secrets[running.one]
    assert running.call(own, 'health', dict(node=running.two)) == 'scope_mismatch'
    assert running.call(own, 'health', dict(node=running.one)) == running.call(own, 'health', {})
    assert beat(running, running.two, secret=running.secrets[running.one]) == 'scope_mismatch'
    assert lease(running, running.two, running.session, 'g2', node_id=running.one) == 'scope_mismatch'


@pytest.mark.parametrize('action', ['issue-grant', 'end-session', 'moderate', 'room-manage', 'webhook-claim', 'usage-evidence', 'usage-seal',
                                    'usage-checkpoint', 'recording-usage', 'transcription-usage-ack', 'transcription-maintain',
                                    'provisioning-create', 'operation', 'room', 'activate', 'beacon-resources', 'transcription-claim', 'recording-claim'])
def test_fleet_work_is_closed_to_nodes(fleet, action):
    assert fleet.call(fleet.secrets[fleet.one], action, {}) == 'node_action_denied'


def test_only_the_running_node_can_act_on_the_call(running):
    other, own = running.secrets[running.two], running.secrets[running.one]
    scope = dict(project=running.project, room=running.room, session=running.session)
    late = grant(running, 'late')
    ticket = dict(token=late['token'], project=running.project, room=running.room)
    refused = {
        'inspect-grant': (ticket, 'replacement_unavailable'),
        'consume-grant': (dict(ticket, protocol=1), 'replacement_unavailable'),
        'admit': (dict(ticket, protocol=1, generation='g1'), 'scope_mismatch'),
        'release-connection': (dict(project=running.project, connection=running.connection), 'scope_mismatch'),
        'lobby-snapshot': (dict(connection=running.connection), 'replacement_unavailable'),
        'lobby-moderate': (dict(connection=running.connection, subject='late', kind='ban_subject', operation_id='x'), 'replacement_unavailable'),
        'retire': (dict(scope, generation='g1'), 'scope_mismatch'),
        'processing-start': (scope, 'replacement_unavailable'),
        'transcription-start': (scope, 'replacement_unavailable'),
        'usage-checkpoints': (dict(checkpoints=[dict(project=running.project, connection=running.connection)]), 'scope_mismatch'),
    }
    for action, (body, code) in refused.items():
        assert running.call(other, action, body) == code, action
    assert running.call(own, 'inspect-grant', ticket)['session'] == running.session
    assert join(running, running.one, late, 'g1')['subject'] == 'late'
    assert running.call(own, 'release-connection', dict(project=running.project, connection=running.connection)) == {'released': True}


def test_only_the_nodes_own_workers_can_take_its_captions(running):
    own, other = running.secrets[running.one], running.secrets[running.two]
    run = dict(run=uuid.uuid4().hex, gateway=uuid.uuid4().hex, pool='captions')
    started = running.call(own, 'processing-start', dict(run, project=running.project, room=running.room, session=running.session,
                                                         url='ws://127.0.0.1:9000/processing'))
    assert started == dict(run=run['run'], state='queued')
    assert running.call(other, 'processing-claim', dict(pool='captions')) is None
    assert running.call(other, 'processing-touch', run) == 'not_found'
    claim = running.call(own, 'processing-claim', dict(pool='captions'))
    assert claim['run'] == run['run'] and claim['url'] == 'ws://127.0.0.1:9000/processing'
    attempt = {key: claim[key] for key in ('run', 'attempt', 'credential')}
    assert running.call(other, 'processing-heartbeat', dict(attempt, pool=claim['pool'])) == 'processing_fenced'
    assert running.call(own, 'processing-heartbeat', attempt)['state'] == 'running'
    assert running.call(own, 'processing-verify', dict(run, **attempt))['state'] == 'running'
    assert running.call(own, 'processing-cancel', run)['state'] == 'cancelled'


def test_polls_return_only_the_nodes_own_sessions(running):
    from flock_control.authority.enforcement import moderate
    operation = uuid.uuid4().hex
    database(lambda: moderate(running.project, dict(kind='remove_participant', room=running.room, subject='host', operation_id=operation)))
    body = dict(sessions=[dict(project=running.project, room=running.room, session=running.session, running=True)])
    identity = digest([running.project, operation])
    receipt = dict(id=identity, project=running.project, generation='g1')
    assert running.call(running.secrets[running.two], 'pending', body) == []
    assert running.call(running.secrets[running.two], 'receipt', receipt) == 'scope_mismatch'
    assert running.call(running.secrets[running.two], 'receipt', dict(receipt, generation='lobby')) == 'replacement_unavailable'
    assert [row['id'] for row in running.call(running.secrets[running.one], 'pending', body)] == [identity]
    assert running.call(running.secrets[running.one], 'receipt', receipt)['delivered'] is True
    assert running.call(running.secrets[running.two], 'reconcile', body) == {'reconciled': True}
    for action in ('pending', 'reconcile'):
        assert running.call(running.secrets[running.one], action, {}) == 'invalid_request'
        assert running.call(running.secrets[running.one], action, dict(body, webhooks=True)) == 'invalid_request'


def test_a_node_can_only_finish_its_own_work_after_the_session_moves(running):
    from flock_control.authority.enforcement import moderate
    from flock_control.authority.lobby import notify
    operation = uuid.uuid4().hex
    database(lambda: moderate(running.project, dict(kind='remove_participant', room=running.room, subject='host', operation_id=operation)))

    notice = uuid.uuid4().hex
    claims = dict(project=running.project, room=running.room, session=running.session)
    database(lambda: notify(claims, 'lobby_changed', notice))

    def move():
        expire(running.session)
        nodes.set_status(running.one, 'Draining')
    database(move)
    assert grant(running, 'next')['signaling_url'] == f'wss://{running.two}.example.com/signal'
    assert lease(running, running.two, running.session, 'g2')['generation'] == 'g2'
    own, other = running.secrets[running.one], running.secrets[running.two]
    scope = dict(project=running.project, connection=running.connection)
    now = str(datetime.now(UTC).replace(tzinfo=None, microsecond=0))
    usage = dict(checkpoints=[dict(scope, execution_generation='g1', source_id='transport', boot_id='boot', leg_type='direct',
                                   sequence='1', cumulative='100', window_start=now, window_end=now)])
    receipt = dict(id=digest([running.project, operation]), project=running.project, generation='g1')
    assert running.call(other, 'usage-checkpoints', usage) == 'scope_mismatch'
    assert running.call(other, 'receipt', receipt) == 'scope_mismatch'
    assert running.call(own, 'usage-checkpoints', usage)['results'][0]['accepted'] is True
    assert running.call(own, 'receipt', receipt)['delivered'] is True
    seen = dict(id=digest([digest([running.project, notice]), 'notice']), project=running.project)
    assert running.call(own, 'receipt', dict(seen, generation='g1')) == 'replacement_unavailable'
    assert running.call(other, 'receipt', dict(seen, generation='g2'))['delivered'] is True
    assert running.call(own, 'release-connection', scope) == {'released': True}
    assert running.call(own, 'retire', dict(project=running.project, session=running.session, generation='g1')) == {'retired': True}
    assert lease(running, running.one, running.session, 'g3') == 'replacement_unavailable'
    assert running.call(own, 'inspect-grant', dict(token=running.token, project=running.project, room=running.room)) == 'replacement_unavailable'
    for action, extra in (('lobby-snapshot', {}), ('lobby-decide', {}), ('lobby-role', {}), ('lobby-moderate', dict(subject='next', kind='ban_subject', operation_id='x'))):
        assert running.call(own, action, dict(connection=running.connection, **extra)) == 'replacement_unavailable', action


def test_a_guest_can_keep_waiting_on_a_node_the_session_has_left(fleet):
    from flock_control.authority.grants import issue
    beat(fleet, fleet.one)
    database(lambda: issue(fleet.project, dict(room=fleet.room, subject='host', role='host', meeting_type='restricted')))
    guest = database(lambda: issue(fleet.project, dict(room=fleet.room, subject='guest', role='guest')))
    ticket = dict(token=guest['token'], project=fleet.project, room=fleet.room)
    own = fleet.secrets[fleet.one]
    assert fleet.call(own, 'lobby-enter', ticket)['status'] == 'waiting'
    beat(fleet, fleet.two)
    database(lambda: nodes.set_status(fleet.one, 'Draining'))
    assert grant(fleet, 'next')['signaling_url'] == f'wss://{fleet.two}.example.com/signal'
    assert fleet.call(own, 'lobby-enter', ticket)['status'] == 'waiting'
    assert fleet.call(own, 'inspect-grant', ticket) == 'replacement_unavailable'
    assert fleet.call(own, 'lobby-leave', ticket) == {'left': True}
    assert fleet.call(own, 'lobby-leave', dict(ticket, token='other')) == 'invalid_grant'


def test_a_session_that_moves_while_a_call_waits_is_not_changed(running, monkeypatch):
    late = grant(running, 'late')
    ticket = dict(token=late['token'], project=running.project, room=running.room, protocol=1)
    owned = nodes.owned_sessions
    answers = iter([True, False])
    monkeypatch.setattr(nodes, 'owned_sessions', lambda node, pairs: owned(node, pairs) if next(answers) else set())
    assert running.call(running.secrets[running.one], 'consume-grant', ticket) == 'replacement_unavailable'
    assert database(lambda: frappe.db.get_value('Connection Intent', dict(session=running.session, subject='late'))) is None


def test_a_session_that_moves_during_reconcile_keeps_its_connections(running, monkeypatch):
    past = datetime.now(UTC).replace(tzinfo=None, year=2020)
    database(lambda: frappe.db.set_value('Connection Intent', running.connection, 'expires_at', past))
    body = dict(sessions=[dict(project=running.project, room=running.room, session=running.session)])

    def status():
        return database(lambda: frappe.db.get_value('Connection Intent', running.connection, 'status'))

    owned = nodes.owned_sessions
    answers = iter([True, False])
    with monkeypatch.context() as moving:
        moving.setattr(nodes, 'owned_sessions', lambda node, pairs: owned(node, pairs) if next(answers) else set())
        assert running.call(running.secrets[running.one], 'reconcile', body) == 'replacement_unavailable'
    assert status() == 'active'
    assert running.call(running.secrets[running.one], 'reconcile', body) == {'reconciled': True}
    assert status() == 'expired'


def test_a_poll_is_refused_when_a_session_moves_while_it_reads(running, monkeypatch):
    body = dict(sessions=[dict(project=running.project, room=running.room, session=running.session)])
    owned = nodes.owned_sessions
    answers = iter([True, False])
    monkeypatch.setattr(nodes, 'owned_sessions', lambda node, pairs: owned(node, pairs) if next(answers) else set())
    assert running.call(running.secrets[running.one], 'pending', body) == 'replacement_unavailable'


def test_a_connection_admitted_elsewhere_meanwhile_is_not_released(running, monkeypatch):
    scope = dict(project=running.project, connection=running.connection)
    holder = node_access._holder
    answers = iter([True, False])
    with monkeypatch.context() as moving:
        moving.setattr(node_access, '_holder', lambda *key: holder(*key) if next(answers) else running.two)
        assert running.call(running.secrets[running.one], 'release-connection', scope) == 'scope_mismatch'
    assert database(lambda: frappe.db.get_value('Connection Intent', running.connection, 'status')) == 'active'


def test_the_fleet_secret_still_works(running):
    body = dict(sessions=[dict(project=running.project, room=running.room, session=running.session)])
    assert running.call('node-access-fleet-' + '0' * 16, 'pending', body) == []
    assert running.call('wrong', 'pending', body) == 'invalid_fleet_credentials'
