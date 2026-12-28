"""Pair independent committed requests, including the worker and scheduler boundaries."""
import hashlib
import io
import json
import os
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import UTC, datetime
from threading import Barrier
from uuid import uuid4

import frappe
import pytest

from flock_control import api, beacon, hooks, pilot, provisioning, telemetry
from flock_control.authority import enforcement, grants, limits, webhooks
from flock_control.authority.operations import ControlError, digest, insert
from flock_control.metering import retention
from flock_control.processing import recording, runs, transcription
from .provisioning_fixtures import cleanup
from .test_metering_ledger import sample
from .test_metering_quarantine import invalid
from .test_project_limits import _record_usage_ms
from .test_telemetry import Services


@pytest.fixture(scope='module')
def site():
    return pilot.find_site()


@pytest.fixture(scope='module')
def exercised(request):
    seen = set()
    yield seen
    selected = {item.originalname for item in request.session.items if item.parent is request.node}
    if request.session.testsfailed or any(name not in selected for name in vars(request.module) if name.startswith('test_')):
        return
    actions = set(api._INTERNAL_ROUTES) | {'usage-quarantine', 'transcription-ack', 'transcription-artifact'}
    actions.update('provisioning-' + action for action in provisioning._API_FIELDS)
    for family, processor in (('processing', runs), ('recording', recording), ('transcription', transcription)):
        actions.update(family + '-' + action for action in processor.WORKER_ACTIONS | processor.GATEWAY_ACTIONS)
    actions.update('recording-' + action for action in recording.APPLICATION_ACTIONS)
    for jobs in hooks.scheduler_events.values():
        for group in jobs.values() if isinstance(jobs, dict) else [jobs]:
            actions.update(group)
    assert not actions - seen


@pytest.fixture
def race(site, session, monkeypatch, tmp_path, exercised):
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_CONTROL_SITE', site)
    monkeypatch.setenv('FLOCK_RECORDING_REALM', uuid4().hex)
    monkeypatch.setenv('FLOCK_PROCESSING_KEYS_DIR', str(tmp_path / 'workers'))
    monkeypatch.delenv('FLOCK_CONTROL_REUSE_SESSION', raising=False)
    fleet, backend, worker_key = uuid4().hex, uuid4().hex, uuid4().hex
    provisioner, operator = 'flpv_' + uuid4().hex, 'jbop_' + uuid4().hex
    (tmp_path / 'fleet-secret').write_text(fleet)
    (tmp_path / 'workers').mkdir()
    for pool in ('recording', 'transcription', session['pool']):
        (tmp_path / 'workers' / pool).write_text(worker_key)
    for name, token in [('provisioners', provisioner), ('metering-operators', operator)]:
        (tmp_path / (name + '.json')).write_text(json.dumps({'reviewer': hashlib.sha256(token.encode()).hexdigest()}))
    key = hashlib.sha256(backend.encode()).hexdigest()
    insert('Backend Credential', key, project=session['project'], secret_hash=key, status='active')
    frappe.db.commit()
    frappe.db.sql('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED')

    def post(action, body):
        path, token = '/internal/v1/' + action, fleet
        family, _, method = action.partition('-')
        processors = {'processing': runs, 'transcription': transcription, 'recording': recording}
        if action == 'usage-quarantine':
            path, token = '/operator/v1/usage-quarantine', operator
        elif family == 'provisioning':
            body = dict(provisioner_authorization='Bearer ' + provisioner, request=body)
        elif family in processors and method in processors[family].WORKER_ACTIONS:
            token = worker_key
        elif action in ('operation', 'room'):
            body = dict(body, backend_authorization='Bearer ' + backend)
        elif action in {'room-policy', 'recording-artifact', 'recording-delivery-status', 'transcription-artifact',
                        'issue-grant', 'webhook-configure', 'ensure-room', 'ensure-session', 'end-session',
                        'get-session', 'moderate', 'room-manage', 'recording-content-share', 'recording-ack',
                        'recording-delete', 'transcription-ack'}:
            body = dict(backend_authorization='Bearer ' + backend, request=body)
        payload = json.dumps(body).encode()
        status = []
        output = api.application(dict(HTTP_AUTHORIZATION='Bearer ' + token, HTTP_X_FLOCK_PROTOCOL='1',
            REQUEST_METHOD='POST', PATH_INFO=path, CONTENT_LENGTH=str(len(payload)), **{'wsgi.input': io.BytesIO(payload)}),
            lambda value, headers: status.append(value))
        result = json.loads(b''.join(output))
        if status != ['200 OK']:
            assert not status[0].startswith('5'), (action, result)
            raise ControlError(result['code'])
        return result

    def pair(fn, *args, mode='same', fresh=False, **kwargs):
        frappe.db.commit()
        gate = Barrier(2, timeout=10)
        starts = [None, None]
        http = isinstance(fn, str)

        def worker(index):
            try:
                if not http:
                    frappe.init(site=site, sites_path=os.getcwd())
                    frappe.connect()
                    frappe.db.sql('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED')
                request = deepcopy(args)
                if fresh and index:
                    request[0]['operation_id'] += '-second'
                for _ in range(100):
                    gate.wait()
                    starts[index] = time.time_ns() // 1_000_000
                    gate.wait()
                    if starts[0] == starts[1]:
                        break
                else:
                    pytest.fail('Could not schedule both workers in one millisecond')
                if http:
                    return post(fn, *request)
                result = fn(*request, **kwargs)
                frappe.db.commit()
                return result
            except ControlError as error:
                if not http:
                    frappe.db.rollback()
                if error.code == mode:
                    return None
                raise
            finally:
                if not http:
                    frappe.destroy()

        with ThreadPoolExecutor(2) as pool, monkeypatch.context() as clock:
            now = time.time_ns() // 1_000_000
            clock.setattr(time, 'time', lambda: now / 1000)
            clock.setattr(runs, 'milliseconds', lambda: now)
            a, b = pool.map(worker, range(2))
        exercised.add(fn if http else f'{fn.__module__}.{fn.__name__}')
        if mode == 'both':
            return a, b
        if mode != 'same':
            assert (a is None) != (b is None)
            return a or b
        assert a == b, fn
        return a
    yield pair
    project = session['project']
    frappe.db.rollback()
    for table in ('jb_processing_attempt', 'jb_processing_audit'):
        frappe.db.sql(f'delete from {table} where run in (select id from jb_processing_run where project=%s)', project)
    for table in ('jb_capture_source', 'jb_capture_source_binding', 'jb_recording'):
        frappe.db.sql(f'delete from {table} where capture=%s', session['run'])
    frappe.db.sql('delete from jb_recording_worker where realm=%s', recording._realm())
    frappe.db.sql('delete from jb_transcription_project where project=%s', project)
    frappe.db.sql('delete from jb_processing_pool where name=%s', session['pool'])
    frappe.db.sql('delete from jb_processing_run where project=%s', project)
    frappe.db.sql('delete from jb_capture where project=%s', project)
    for kind in ('Webhook Event', 'Webhook Stream', 'Webhook Subscription', 'Usage Ledger Entry', 'Usage Generation'):
        frappe.db.delete(kind, dict(project=project))
    frappe.db.commit()
    cleanup([], projects=[project])


def events(project):
    payloads = frappe.get_all('Webhook Event', filters=dict(project=project), pluck='payload', limit_page_length=0)
    return Counter(json.loads(payload)['type'] for payload in payloads)


def test_subscription(race):
    config = dict(url='https://example.invalid/hook', secret=uuid4().hex)
    first = race('webhook-configure', config)
    rotated = race('webhook-configure', dict(config, secret=uuid4().hex))
    assert first['key_id'] != rotated['key_id']
    assert not race('webhook-configure', {})['configured']


def test_operation_without_delivery(race):
    assert race('operation', dict(operation_id='ensure'))['enforcement'] is None


@pytest.mark.usefixtures('webhooks_claimed_first')
def test_webhook_delivery(race, session):
    project = session['project']
    webhooks.configure(project, dict(url='https://example.invalid/hook', secret=uuid4().hex))
    key = uuid4().hex
    race(webhooks.emit, project, 'room', 'room_started', dict(session=session['session']), key)
    assert frappe.db.get_value('Webhook Stream', digest([project, 'room']), 'sequence') == 1
    batches = race('webhook-claim', dict(housekeeping=True), mode='both')
    [event] = [e for batch in batches for e in batch['events'] if e['id'] == key]
    assert event['headers']['x-flock-idempotency-key'] == key
    failed = dict(id=key, token=event['token'], ok=False)
    race('webhook-ack', failed)
    assert frappe.db.get_value('Webhook Event', key, ['attempts', 'delivered']) == (1, 0)
    with pytest.raises(ControlError, match='stale_delivery'):
        webhooks.ack(dict(failed, ok=True))
    frappe.db.set_value('Webhook Event', key, 'next_at', 0)
    retries = race('webhook-claim', dict(housekeeping=False), mode='both')
    [retry] = [e for batch in retries for e in batch['events'] if e['id'] == key]
    assert retry['body'] == event['body'] and retry['token'] != event['token']
    with pytest.raises(ControlError, match='stale_delivery'):
        webhooks.ack(failed)
    race('webhook-ack', dict(id=key, token=retry['token'], ok=True))
    assert frappe.db.get_value('Webhook Event', key, ['attempts', 'delivered']) == (2, 1)


@pytest.mark.parametrize('fresh', [False, True])
def test_room_lifecycle(race, session, fresh):
    project, room = session['project'], 'meeting'
    race('webhook-configure', dict(url='https://example.invalid/hook', secret=uuid4().hex))
    race('ensure-room', dict(room=room, operation_id='room', settings=dict(meeting_type='restricted')), fresh=fresh)
    sid = race('ensure-session', dict(room=room, operation_id='meeting'), fresh=fresh)['session']
    scope = dict(project=project, room=room, session=sid)
    owner = dict(scope, generation='owner', node_id='node', worker_id='worker')
    race('lease', owner)

    def ticket(subject, role='member'):
        token = race('issue-grant', dict(room=room, subject=subject, role=role, operation_id=subject))['token']
        assert frappe.db.count('Grant', dict(project=project, subject=subject)) == 1
        return dict(scope, incarnation=1, token=token, protocol=1, generation='owner', operation_id='join-' + subject)

    consume = dict(fresh=fresh, mode='grant_replayed' if fresh else 'same')
    host = race('admit', ticket('host', 'host'), **consume)
    actor = dict(connection=host['connection'])
    visitor = ticket('visitor')
    assert race('lobby-enter', visitor)['status'] == 'waiting'
    race('inspect-grant', visitor)
    race('lobby-leave', visitor)
    race('lobby-enter', ticket('denied'))
    [denied] = race('lobby-snapshot', actor)['waiting']
    race('lobby-decide', dict(actor, operation_id='deny', entries=[denied], decision='deny'), fresh=fresh)
    member = ticket('member')
    race('lobby-enter', member)
    [waiting] = race('lobby-snapshot', actor)['waiting']
    race('lobby-decide', dict(actor, operation_id='decide', entries=[waiting], decision='admit'), fresh=fresh)
    race('room-manage', dict(scope, actor='host', action='approve', subject='member', operation_id='approve'), fresh=fresh)
    person = race('consume-grant', member, **consume)
    race('activate', dict(owner, connection=person['connection']))
    assert frappe.db.count('Connection Intent', dict(project=project, status='active')) == 2
    with pytest.raises(ControlError, match='authority_expired'):
        enforcement.activate(dict(owner, connection=person['connection'], generation='other'))
    assert race('room', scope)['participants'] == 2
    race('room-policy', scope)
    race('moderate', dict(scope, kind='spotlight', subject='member', operation_id='spot'), fresh=fresh)
    assert frappe.db.count('Outbox', dict(project=project, topic='spotlight')) == 1
    race('moderate', dict(scope, kind='close_endpoint', subject='visitor', endpoint='unused', operation_id='close'), fresh=fresh)
    assert frappe.db.count('Outbox', dict(project=project, topic='close_endpoint')) == 1
    race('lobby-role', dict(actor, subject='member', role='cohost', operation_id='role'), fresh=fresh)
    assert frappe.db.count('Outbox', dict(project=project, topic='role_changed')) == 1
    assert frappe.db.count('Outbox', dict(project=project, topic='lobby_changed')) == 2
    race('lobby-moderate', dict(actor, kind='remove_participant', subject='visitor', operation_id='kick'), fresh=fresh)
    notices = frappe.db.count('Outbox', dict(project=project, topic='lobby_changed'))
    race('lobby-moderate', dict(actor, kind='remove_participant', subject='visitor', operation_id='kick-again'))
    assert frappe.db.count('Outbox', dict(project=project, topic='lobby_changed')) == notices
    race('moderate', dict(scope, kind='ban_subject', subject='visitor', operation_id='ban'), fresh=fresh)
    assert race('pending', dict(sessions=[scope]))
    for topic in ('remove_participant', 'ban_subject'):
        assert frappe.db.count('Outbox', dict(project=project, topic=topic)) == 1
    assert race('operation', dict(operation_id='kick'))['enforcement']['delivered_at']
    if fresh:
        assert race('operation', dict(operation_id='kick-second')) == race('operation', dict(operation_id='kick'))
    race('receipt', dict(owner, id=frappe.db.get_value('Outbox', dict(project=project, topic='ban_subject'), 'name')))
    if fresh:
        assert race('operation', dict(operation_id='ban-second')) == race('operation', dict(operation_id='ban'))
    race('reconcile', dict(sessions=[scope]))
    _record_usage_ms(project, sid, host['connection'], 'owner', 60000)
    race(limits.emit_budget_alert, project, dict(monthly_budget_minutes=1, budget_alert_percent=80))
    race('release-connection', dict(actor, project=project, operation_id='release'), fresh=fresh)
    race('retire', owner)
    race('end-session', dict(scope, operation_id='end'), fresh=fresh)
    assert frappe.db.count('Outbox', dict(project=project, topic='end_session')) == 1
    assert race('get-session', dict(scope, retire_idle=True))['status'] == 'ended'
    race('moderate', dict(scope, kind='end_room', operation_id='end-room'), fresh=fresh)
    assert frappe.db.count('Outbox', dict(project=project, topic='end_room')) == 1
    assert events(project) == Counter(room_started=1, room_ended=1, participant_joined=2, participant_left=2,
                                      lobby_waiting=3, lobby_left=1, lobby_admitted=1, lobby_denied=1, project_budget_alert=2)


def test_moderation_before_a_session(race, session):
    race('ensure-room', dict(room='empty', operation_id='room'))
    for kind in ('ban_subject', 'end_room'):
        race('moderate', dict(room='empty', kind=kind, subject='visitor', operation_id=kind), fresh=True)
        assert frappe.db.count('Outbox', dict(project=session['project'], topic=kind)) == 1


def test_heartbeat(race, monkeypatch):
    race('health', {})
    monkeypatch.setattr(beacon, 'TOKEN_HASH', uuid4().hex)
    token = beacon.issue_token()['token']
    try:
        race('beacon-resources', dict(beacon_authorization='token ' + token))
    finally:
        frappe.db.delete('DefaultValue', dict(name=beacon.TOKEN_HASH))
        frappe.db.commit()
    node = 'replay-' + uuid4().hex[:10]
    try:
        race('node-heartbeat', dict(node=node, participants=1, workers=2, signaling_url=f'wss://{node}.example.org/signal'))
        assert frappe.db.count('Media Node', dict(name=node)) == 1
    finally:
        frappe.db.delete('Media Node', dict(name=node))
        frappe.db.commit()


@pytest.mark.parametrize('fresh', [False, True])
def test_usage(race, fresh):
    b = sample()
    b['window_start'] = b['window_end'] = str(datetime.now(UTC).replace(tzinfo=None))
    assert race('usage-checkpoint', b)['quantity'] == '100'
    tail = dict(b, sequence='2', waived=True, reason='gateway_restart')
    assert len(race('usage-checkpoints', dict(checkpoints=[tail]))['results']) == 1
    identity = json.dumps([b[k] for k in ('project','source_id','boot_id','execution_generation','leg_type')], separators=(',', ':'))
    assert race('usage-retirement', dict(sources=[dict(identity=identity, sequence='2')]))['retired']
    view = dict(project=b['project'], period=b['window_end'][:7], operation_id='view')
    sid = frappe.db.get_value('Connection Intent', b['connection'], 'session')
    assert race('usage-evidence', dict(project=b['project'], session=sid))['direct'] == '100'
    assert race('usage-revision', view, fresh=fresh)['quantity'] == '100'
    assert race('usage-seal', dict(view, operation_id='seal'), fresh=fresh)['sealed']
    assert frappe.db.count('Usage Revision', dict(project=b['project'], period=view['period'])) == 2
    bad = invalid()
    race('usage-quarantine', dict(checkpoint=json.dumps(bad), reason='Confirmed reversed window'))
    assert frappe.db.count('Usage Quarantine Receipt', dict(project=bad['project'])) == 1


def test_caption_worker(race, session):
    race('processing-start', session)
    attempt = race('processing-claim', dict(pool=session['pool']), mode='claim')
    race('processing-heartbeat', attempt)
    race('processing-touch', session)
    race('processing-verify', {**session, **attempt})
    race('processing-cancel', session)
    assert frappe.db.sql('select count(*) from jb_processing_attempt where run=%s', session['run'])[0][0] == 1


def test_jobs(race, session, monkeypatch):
    project = session['project']
    key = uuid4().hex
    insert('Outbox', key, project=project, operation=digest([project, 'ensure']), topic='ensure_session', payload='{}')
    frappe.db.set_value('Outbox', key, 'creation', '1900-01-01')
    sweeps = race(retention.run, created_before='1901-01-01', mode='both')
    assert sum(batch.get('outbox', {}).get('ensure_session', 0) for batch in sweeps) == 1
    assert not frappe.db.exists('Outbox', key)
    sent = []
    monkeypatch.setattr(telemetry, 'enabled', lambda: True)
    monkeypatch.setattr(telemetry, '_settings', lambda: None)

    def send(settings, path, payload):
        sent.append(path)
        time.sleep(.2)
    monkeypatch.setattr(telemetry, '_send', send)
    monkeypatch.setattr(telemetry, 'CURSOR', uuid4().hex)
    try:
        race(telemetry.publish)
    finally:
        frappe.cache.delete_value(telemetry.CURSOR)
    assert sent.count('/v1/ingest') == 1


@pytest.mark.parametrize('fresh', [False, True])
def test_provisioning(race, fresh):
    identity = dict(site_uuid=str(uuid4()), environment='fixture-production')

    def issue(action, **fields):
        request = dict(identity, operation_id=action, identity_confirmed=True, **fields)
        if fresh and action == 'rotate':
            winner = race('provisioning-rotate', request, mode='credential_conflict', fresh=True)
            assert 'credential' in winner
            return winner
        responses = race('provisioning-' + action, request, mode='both', fresh=fresh)
        [created] = [result for result in responses if 'credential' in result]
        assert all(result['project'] == created['project'] for result in responses)
        return created

    try:
        race('provisioning-ping', {})
        first = issue('bootstrap')
        race('provisioning-describe', identity)
        issue('rotate', expected_credential=first['credential_hash'])
        race('provisioning-limits', dict(identity, limits=dict(monthly_speech_minutes=100)))
        for action in ('suspend', 'resume', 'revoke', 'archive'):
            race('provisioning-' + action, identity)
    finally:
        cleanup([identity['site_uuid']])


@pytest.mark.parametrize('retry', [None, 'recording', 'transcription'])
def test_media_jobs(race, session, monkeypatch, tmp_path, retry):
    def reschedule(kind, attempt, worker):
        assert race(kind + '-finish', dict(attempt, retry=True))['state'] == 'retry_wait'
        assert frappe.db.sql("select count(*) from jb_processing_audit where run=%s and event='retry_scheduled'",
                             attempt['run'])[0][0] == 1
        frappe.db.sql('update jb_processing_run set retry_at=0 where id=%s', attempt['run'])
        replacement = race(kind + '-claim', worker, mode='claim')
        module = recording if kind == 'recording' else transcription
        with pytest.raises(ControlError, match='processing_fenced'):
            module.dispatch('finish', dict(attempt, retry=True))
        return replacement

    for kind in ('RECORDING', 'TRANSCRIPTION'):
        monkeypatch.setenv(f'FLOCK_{kind}_CAPTURE_BYTES', str(1024**2))
        monkeypatch.setenv(f'FLOCK_{kind}_MIN_FREE_BYTES', '0')
    project, capture = session['project'], session['run']
    worker = dict(pool='recording', worker=uuid4().hex)
    race('recording-claim', worker)
    owner = dict(session, generation='owner', node_id='node', worker_id='worker')
    enforcement.lease(owner)
    token = grants.issue(project, dict(room='room', subject='ada'))['token']
    connection = grants.admit(dict(owner, token=token, protocol=1))['connection']
    body = dict(owner, connection=connection, outputs=dict(video=True, transcription=True),
                recording_url='ws://127.0.0.1:8300/signal')
    race('webhook-configure', dict(url='https://example.invalid/hook', secret=uuid4().hex))
    race('transcription-start', body)
    attempt = race('recording-claim', worker, mode='claim')
    grant = dict(attempt, gateway=session['gateway'])
    card = dict(title='Plan', sharer_name='Ana', kind='document')
    race('recording-content-share', dict(session=session['session'], sequence=1, share=card))
    race('recording-attach', grant, mode='processing_fenced')
    assert race('recording-verify', grant)['content_share'] == card
    race('recording-ready', attempt)
    assert race('recording-status', body)['ready']
    race('recording-heartbeat', dict(attempt, worker=worker['worker']))
    race('transcription-touch', body)
    source = uuid4().hex
    binding = dict(connection=connection, generation='owner', observed=runs.milliseconds())
    race('transcription-append', dict(body, source=source, start_ms=0, pcm='0001'*2400,
                            speaker_id='ada', speaker_name='Ada', binding=binding))
    race('transcription-gap', dict(body, start_ms=100, end_ms=200))
    race('transcription-audio-interrupted', body)
    race('transcription-stop', body)
    if retry == 'recording':
        attempt = reschedule('recording', attempt, worker)
    directory = tmp_path / 'recordings' / capture
    directory.mkdir(parents=True)
    (directory / (attempt['attempt'] + '.mp4')).write_bytes(b'artifact')
    race('recording-finish', dict(attempt, duration_ms=100))
    job = race('transcription-claim', dict(pool='transcription'), mode='claim')
    if retry == 'transcription':
        job = reschedule('transcription', job, dict(pool='transcription'))
    race('transcription-heartbeat', job)
    race('transcription-source', dict(job, source=source))
    race('transcription-checkpoint', dict(job, source=source, transcribed=True, text='Hello'))
    race('transcription-finish', job)
    scope = dict(capture=capture)
    race('transcription-metrics', {})
    artifact = race('transcription-artifact', scope)
    assert race('recording-artifact', scope)['attempt'] == attempt['attempt']
    for module, key in ((recording, attempt['run']), (transcription, source)):
        prefix = module.POOL + '-' + key
        assert sum(item['source_id'] == prefix for item in race(module.POOL + '-usage', {})) == 1
        race(module.POOL + '-usage-ack', dict(sources=[prefix]))
        assert not any(item['source_id'] == prefix for item in race(module.POOL + '-usage', {}))
        race(module.POOL + '-ack', scope)
    assert race('recording-delivery-status', scope)['acknowledged']
    race('recording-delete', scope)
    race('recording-maintain', {}, mode='both')
    race('transcription-maintain', {})
    assert events(project) == Counter(recording_completed=1, transcription_completed=1)
    assert len(artifact['segments']) == 1
    assert artifact['gaps'].count(dict(start_ms=100, end_ms=200, reason='source_interrupted')) == 1


def test_telemetry_token_issuance(race, monkeypatch):
    services = Services()
    settings = frappe._dict(FLOCK_DATUM_URL=services.url, FLOCK_CENTRAL_URL=services.url,
                            FLOCK_CENTRAL_TOKEN=uuid4().hex, FLOCK_DATUM_REGION=uuid4().hex)
    monkeypatch.setattr(telemetry, 'enabled', lambda: True)
    monkeypatch.setattr(telemetry, '_settings', lambda: settings)
    try:
        for action in ('datum-token', 'tern-datum-token'):
            race(action, dict(node='media-1'))
        assert len(services.seen['token']) == 2
    finally:
        for name in ('media-1', 'tern:media-1'):
            frappe.cache.delete_value(telemetry._token_key(settings, name))
        services.server.shutdown()
        services.server.server_close()
