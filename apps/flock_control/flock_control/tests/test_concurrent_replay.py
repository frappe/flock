"""Repeat one committed request from two threads at once and check it takes effect once."""
import json
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import frappe
import pytest

from flock_control import telemetry
from flock_control.authority import enforcement, grants, lobby, sessions, webhooks
from flock_control.authority.operations import ControlError
from flock_control.processing import recording, transcription
from .conftest import _connect
from .provisioning_fixtures import cleanup
from .test_telemetry import Services

HOOK = dict(url='https://example.invalid/hook', secret='s' * 32)


def twice(fn, *args, fresh=False):
    frappe.db.commit()
    gate = Barrier(2, timeout=10)

    def work(index):
        _connect()
        try:
            request = list(args)
            if fresh and index:
                request[-1] = dict(request[-1], operation_id=uuid4().hex)
            gate.wait()
            result = fn(*request)
            frappe.db.commit()
            return result
        finally:
            frappe.destroy()

    with ThreadPoolExecutor(2) as pool:
        first, second = pool.map(work, range(2))
    assert first == second
    return first


@pytest.fixture
def project(session):
    name = session['project']
    yield name
    frappe.db.rollback()
    for table in ('jb_processing_attempt', 'jb_processing_audit'):
        frappe.db.sql(f'delete from {table} where run in (select id from jb_processing_run where project=%s)', name)
    for table in ('jb_capture_source', 'jb_capture_source_binding', 'jb_recording'):
        frappe.db.sql(f'delete from {table} where capture=%s', session['run'])
    for table in ('jb_transcription_project', 'jb_processing_run', 'jb_capture'):
        frappe.db.sql(f'delete from {table} where project=%s', name)
    for kind in ('Webhook Event', 'Webhook Stream', 'Webhook Subscription'):
        frappe.db.delete(kind, dict(project=name))
    frappe.db.commit()
    cleanup([], projects=[name])


@pytest.mark.usefixtures('webhooks_claimed_first')
def test_webhooks(project):
    first = twice(webhooks.configure, project, HOOK)
    assert twice(webhooks.configure, project, dict(HOOK, secret='t' * 32))['key_id'] != first['key_id']
    key = uuid4().hex
    webhooks.emit(project, 'room', 'room_started', {}, key)
    [event] = [e for e in webhooks.claim(dict(housekeeping=False))['events'] if e['id'] == key]
    failed = dict(id=key, token=event['token'], ok=False)
    twice(webhooks.ack, failed)
    assert frappe.db.get_value('Webhook Event', key, ['attempts', 'delivered']) == (1, 0)
    with pytest.raises(ControlError, match='stale_delivery'):
        webhooks.ack(dict(failed, ok=True))


@pytest.mark.parametrize('fresh', [False, True])
def test_lobby_and_activation(project, fresh):
    webhooks.ensure_room(project, dict(room='meeting', operation_id='room', settings=dict(meeting_type='restricted')))
    sid = sessions.ensure(project, dict(room='meeting', operation_id='meeting'))['session']
    scope = dict(project=project, room='meeting', session=sid)
    owner = dict(scope, generation='owner', node_id='node', worker_id='worker')
    enforcement.lease(owner)

    def ticket(subject, role='member'):
        token = grants.issue(project, dict(room='meeting', subject=subject, role=role))['token']
        return dict(scope, incarnation=1, token=token, protocol=1, generation='owner', operation_id='join-' + subject)

    actor = dict(connection=grants.admit(ticket('host', 'host'))['connection'])
    member, _guest = ticket('member'), ticket('guest')
    lobby.enter(member)
    [waiting] = lobby.snapshot(actor)['waiting']
    twice(lobby.decide, dict(actor, operation_id='decide', entries=[waiting], decision='admit'), fresh=fresh)
    twice(lobby.manage, project, dict(scope, actor='host', action='approve', subject='guest', operation_id='approve'), fresh=fresh)
    twice(enforcement.activate, dict(owner, connection=grants.consume(member)['connection']))
    twice(lobby.set_role, dict(actor, subject='member', role='cohost', operation_id='role'), fresh=fresh)
    assert frappe.db.count('Outbox', dict(project=project, topic='lobby_changed')) == 2
    assert frappe.db.count('Outbox', dict(project=project, topic='role_changed')) == 1
    assert enforcement.observe_closure(project, 'unknown') is None


def test_media_retries(session, project, monkeypatch, tmp_path):
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_RECORDING_REALM', uuid4().hex)
    for kind in ('RECORDING', 'TRANSCRIPTION'):
        monkeypatch.setenv(f'FLOCK_{kind}_CAPTURE_BYTES', str(1024**2))
        monkeypatch.setenv(f'FLOCK_{kind}_MIN_FREE_BYTES', '0')

    def retried(module, worker, attempt):
        assert twice(module.dispatch, 'finish', dict(attempt, retry=True))['state'] == 'retry_wait'
        frappe.db.sql('update jb_processing_run set retry_at=0 where id=%s', attempt['run'])
        return module.dispatch('claim', worker)

    worker = dict(pool='recording', worker=uuid4().hex)
    recording.dispatch('claim', worker)
    owner = dict(session, generation='owner', node_id='node', worker_id='worker')
    enforcement.lease(owner)
    token = grants.issue(project, dict(room='room', subject='ada'))['token']
    body = dict(owner, connection=grants.admit(dict(owner, token=token, protocol=1))['connection'],
                outputs=dict(video=True, transcription=True), recording_url='ws://127.0.0.1:8300/signal')
    webhooks.configure(project, HOOK)
    transcription.dispatch('start', body)
    attempt = recording.dispatch('claim', worker)
    recording.dispatch('attach', dict(attempt, gateway=session['gateway']))
    recording.dispatch('ready', attempt)
    twice(transcription.dispatch, 'gap', dict(body, start_ms=100, end_ms=200))
    gaps = json.loads(frappe.db.sql('select gaps from jb_capture where id=%s', session['run'])[0][0])
    assert gaps == [dict(start_ms=100, end_ms=200, reason='source_interrupted')]
    twice(transcription.dispatch, 'stop', body)
    attempt = retried(recording, worker, attempt)
    directory = tmp_path / 'recordings' / session['run']
    directory.mkdir(parents=True)
    (directory / (attempt['attempt'] + '.mp4')).write_bytes(b'artifact')
    twice(recording.dispatch, 'finish', dict(attempt, duration_ms=100))
    pool = dict(pool='transcription')
    twice(transcription.dispatch, 'finish', retried(transcription, pool, transcription.dispatch('claim', pool)))
    events = Counter(json.loads(payload)['type'] for payload in
                     frappe.get_all('Webhook Event', filters=dict(project=project), pluck='payload'))
    assert events == Counter(recording_completed=1, transcription_completed=1)


def test_telemetry(project, monkeypatch):
    services = Services()
    settings = frappe._dict(FLOCK_DATUM_URL=services.url, FLOCK_CENTRAL_URL=services.url,
                            FLOCK_CENTRAL_TOKEN=uuid4().hex, FLOCK_DATUM_REGION=project)
    sent = []
    try:
        twice(telemetry._token, settings, 'media-1')
        assert len(services.seen['token']) == 1
        monkeypatch.setattr(telemetry, 'enabled', lambda: True)
        monkeypatch.setattr(telemetry, '_settings', lambda: settings)
        monkeypatch.setattr(telemetry, '_send_errors', lambda _settings: None)
        monkeypatch.setattr(telemetry, '_send', lambda *_args: (sent.append(1), time.sleep(.2)))
        twice(telemetry.publish)
        assert len(sent) == 1
    finally:
        frappe.cache.delete_value(telemetry._token_key(settings, 'media-1'))
        services.server.shutdown()
        services.server.server_close()
