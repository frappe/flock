"""Security invariants: project isolation, single-use grants, host-only authority and credential rotation."""
import hashlib
import io
import json
import secrets
import uuid

import frappe
import pytest

from flock_control.authority import lobby
from flock_control.authority.operations import insert
from flock_control.benchmark_cleanup import delete_project_rows
from flock_control.processing import recording, transcription as capture
from .test_join_concurrency import connect

FLEET = 'security-invariants-fleet'
PROVISIONER = 'flpv_security-invariants'


def run(fn):
    connect()
    try:
        result = fn()
        frappe.db.commit()
        return result
    finally:
        frappe.destroy()


def session(call, account, room, operation_id='ensure'):
    return call('ensure-session', dict(backend_authorization='Bearer ' + account['secret'],
                                       request=dict(room=room, operation_id=operation_id)))


def grant(call, account, room, subject, **extra):
    return call('issue-grant', dict(backend_authorization='Bearer ' + account['secret'],
                                    request=dict(room=room, subject=subject, **extra)))


def lease(call, account, selected, generation='owner'):
    return call('lease', dict(project=account['project'], session=selected['session'], generation=generation,
                              node_id='node', worker_id='worker'))


def publish(account, selected, storage):
    """Drive one capture to a downloadable transcript and recording artifact."""
    gateway, worker, capture_id, source = (uuid.uuid4().hex for _ in range(4))
    body = dict(run=capture_id, gateway=gateway, project=account['project'], room=selected['room'],
                session=selected['session'], outputs=dict(video=True, transcription=True),
                recording_url='ws://127.0.0.1:8300/signal', title='standup')
    run(lambda: recording.dispatch('claim', dict(pool='recording', worker=worker)))
    run(lambda: capture.dispatch('start', body))
    run(lambda: capture.dispatch('append', dict(body, source=source, start_ms=0, speaker_id='alice',
                                                speaker_name='Alice', pcm='0100' * 2400)))
    attempt = run(lambda: recording.dispatch('claim', dict(pool='recording', worker=worker)))
    assert attempt['capture'] == capture_id
    run(lambda: recording.dispatch('attach', dict(attempt, gateway=gateway)))
    run(lambda: recording.dispatch('ready', attempt))
    media = storage / 'recordings' / capture_id
    media.mkdir(parents=True)
    (media / (attempt['attempt'] + '.mp4')).write_bytes(b'artifact')
    run(lambda: recording.dispatch('finish', dict(attempt, duration_ms=1000)))
    run(lambda: capture.dispatch('stop', dict(body, reason='host_stop')))
    job = run(lambda: capture.dispatch('claim', dict(pool=capture.POOL)))
    assert job['work']['sources'][0]['source_id'] == source
    run(lambda: capture.dispatch('checkpoint', dict(job, source=source, text='Good morning.')))
    run(lambda: capture.dispatch('finish', job))
    return capture_id


@pytest.fixture
def control(tmp_path, monkeypatch):
    (tmp_path / 'fleet-secret').write_text(FLEET)
    (tmp_path / 'provisioners.json').write_text(json.dumps({'security': hashlib.sha256(PROVISIONER.encode()).hexdigest()}))
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('FLOCK_RECORDING_REALM', uuid.uuid4().hex)
    monkeypatch.setenv('FLOCK_RECORDING_MIN_FREE_BYTES', '0')
    monkeypatch.setenv('FLOCK_TRANSCRIPTION_MIN_FREE_BYTES', '0')
    connect()
    accounts = {}
    for label in ('a', 'b'):
        project, secret = f'sec-{label}-{uuid.uuid4().hex[:8]}', secrets.token_hex(32)
        hashed = hashlib.sha256(secret.encode()).hexdigest()
        insert('Project', project, status='active', resource_version=0)
        insert('Backend Credential', hashed, project=project, secret_hash=hashed, status='active')
        accounts[label] = dict(project=project, secret=secret)
    frappe.db.commit()
    from flock_control.api import application

    def call(action, body, fleet=FLEET):
        payload = json.dumps(body).encode()
        status = []
        output = application(dict(HTTP_AUTHORIZATION='Bearer ' + fleet, HTTP_X_FLOCK_PROTOCOL='1',
                                  REQUEST_METHOD='POST', PATH_INFO='/internal/v1/' + action,
                                  CONTENT_LENGTH=str(len(payload)), **{'wsgi.input': io.BytesIO(payload)}),
                            lambda value, headers: status.append(value))
        return int(status[0].split()[0]), json.loads(b''.join(output))

    yield call, accounts
    connect()
    for account in accounts.values():
        delete_project_rows(account['project'])
    frappe.db.commit()
    frappe.destroy()


def test_a_project_credential_cannot_reach_another_project(control, tmp_path):
    call, accounts = control
    a, b = accounts['a'], accounts['b']
    room = 'room-' + uuid.uuid4().hex[:8]
    status, selected = session(call, a, room)
    assert status == 200
    status, issued = grant(call, a, room, 'alice')
    assert status == 200
    hook = dict(url='https://alpha.invalid/hook', secret='s' * 40)
    assert call('webhook-configure', dict(backend_authorization='Bearer ' + a['secret'], request=hook))[0] == 200
    capture_id = publish(a, selected, tmp_path)
    assert call('transcription-artifact', dict(backend_authorization='Bearer ' + a['secret'],
                                               request=dict(capture=capture_id)))[0] == 200
    assert call('recording-artifact', dict(backend_authorization='Bearer ' + a['secret'],
                                           request=dict(capture=capture_id)))[0] == 200
    foreign = dict(backend_authorization='Bearer ' + b['secret'])
    refused = [
        ('issue-grant', dict(request=dict(room=room, subject='alice', project=a['project'])), 403, 'scope_mismatch'),
        ('moderate', dict(request=dict(kind='ban_subject', room=room, subject='alice', operation_id='foreign')), 404, 'not_found'),
        ('room-policy', dict(request=dict(room=room, session=selected['session'])), 404, 'not_found'),
        ('room-manage', dict(request=dict(room=room, session=selected['session'], actor='alice', action='snapshot')), 404, 'not_found'),
        ('end-session', dict(request=dict(room=room, session=selected['session'], operation_id='foreign')), 404, 'not_found'),
        ('get-session', dict(request=dict(room=room)), 404, 'not_found'),
        ('room', dict(project=a['project'], room=room), 403, 'scope_mismatch'),
        ('operation', dict(operation_id='ensure'), 404, 'not_found'),
        ('transcription-artifact', dict(request=dict(capture=capture_id)), 404, 'not_found'),
        ('recording-artifact', dict(request=dict(capture=capture_id)), 404, 'not_found'),
        ('recording-delete', dict(request=dict(capture=capture_id)), 404, 'not_found'),
        ('issue-grant', dict(backend_authorization='Bearer ' + issued['token'], request=dict(room=room, subject='eve')), 403, 'invalid_credentials'),
        ('provisioning-limits', dict(provisioner_authorization='Bearer ' + b['secret'], request=dict(
            site_uuid=str(uuid.uuid4()), environment='production', limits=dict(max_room_participants=1))), 403, 'invalid_provisioner_credentials'),
    ]
    for action, body, status, code in refused:
        refused_status, result = call(action, {**foreign, **body})
        assert (refused_status, result['code']) == (status, code), action
    assert call('webhook-configure', {**foreign, 'request': dict(url='https://beta.invalid/hook', secret='s' * 40)})[0] == 200
    assert run(lambda: frappe.db.get_value('Webhook Subscription', a['project'], 'url')) == hook['url']
    assert run(lambda: frappe.db.get_value('Webhook Subscription', b['project'], 'url')) == 'https://beta.invalid/hook'
    assert call('room', dict(backend_authorization='Bearer ' + a['secret'], project=a['project'], room=room))[0] == 200
    assert session(call, a, room)[1]['status'] == 'active'
    assert grant(call, a, room, 'alice')[0] == 200
    assert grant(call, b, room, 'alice')[1]['project'] == b['project']
    assert run(lambda: frappe.db.count('Connection Intent', {'project': a['project']})) == 0


def test_a_participant_grant_cannot_cross_projects(control):
    call, accounts = control
    a, b = accounts['a'], accounts['b']
    room, other = 'room-' + uuid.uuid4().hex[:8], 'other-' + uuid.uuid4().hex[:8]
    assert session(call, a, room)[0] == 200
    assert session(call, a, other, 'ensure-other')[0] == 200
    assert session(call, b, room)[0] == 200
    status, issued = grant(call, a, room, 'alice')
    assert status == 200
    for action, body in [
        ('inspect-grant', dict(project=b['project'], room=room)),
        ('consume-grant', dict(project=b['project'], room=room, protocol=1)),
        ('admit', dict(project=b['project'], room=room, protocol=1, generation='owner')),
        ('lobby-enter', dict(project=b['project'], room=room)),
        ('inspect-grant', dict(project=a['project'], room=other)),
        ('consume-grant', dict(project=a['project'], room=other, protocol=1)),
    ]:
        assert call(action, dict(token=issued['token'], **body)) == (
            403, {'code': 'scope_mismatch', 'message': 'Grant does not authorize this project/room'}), action
    assert call('inspect-grant', dict(token=issued['token'], project=a['project'], room=room))[0] == 200
    assert run(lambda: frappe.db.count('Connection Intent', {'project': a['project']})) == 0
    assert run(lambda: frappe.db.count('Connection Intent', {'project': b['project']})) == 0


def test_a_consumed_grant_cannot_be_replayed(control):
    call, accounts = control
    a = accounts['a']
    room = 'room-' + uuid.uuid4().hex[:8]
    selected = session(call, a, room)[1]
    assert lease(call, a, selected)[0] == 200
    issued = grant(call, a, room, 'alice')[1]
    proof = dict(token=issued['token'], project=a['project'], room=room, protocol=1, generation='owner')
    status, claims = call('admit', dict(proof, operation_id='admit-1'))
    assert status == 200
    for action, body in [('admit', dict(operation_id='admit-2')), ('lobby-enter', {}), ('consume-grant', dict(operation_id='consume-1'))]:
        assert call(action, {**proof, **body})[1]['code'] == 'grant_replayed', action
    renewal = dict(token=grant(call, a, room, 'alice')[1]['token'], project=a['project'], room=room,
                   protocol=1, renew_connection=claims['connection'])
    assert call('consume-grant', dict(renewal, operation_id='renew-1'))[0] == 200
    for extra in [dict(operation_id='renew-2'), dict(operation_id='renew-3', renew_connection='other')]:
        assert call('consume-grant', {**renewal, **extra})[1]['code'] == 'grant_replayed', extra
    assert run(lambda: frappe.db.count('Connection Intent', {'project': a['project']})) == 1


def test_a_guest_connection_cannot_use_host_authority(control):
    call, accounts = control
    a = accounts['a']
    room = 'room-' + uuid.uuid4().hex[:8]
    selected = session(call, a, room)[1]
    assert lease(call, a, selected)[0] == 200
    host, guest = grant(call, a, room, 'host', role='host')[1], grant(call, a, room, 'guest', role='guest')[1]
    admitted = {}
    for subject, issued in (('host', host), ('guest', guest)):
        status, claims = call('admit', dict(token=issued['token'], project=a['project'], room=room, protocol=1,
                                            generation='owner', operation_id='admit-' + subject))
        assert status == 200
        admitted[subject] = claims
    assert admitted['guest']['role'] == 'guest'
    connection = admitted['guest']['connection']
    for action, body in [
        ('lobby-snapshot', dict(connection=connection)),
        ('lobby-decide', dict(connection=connection, decision='admit', entries=[dict(id='x', revision='y')], operation_id='decide')),
        ('lobby-role', dict(connection=connection, subject='host', role='cohost', operation_id='role')),
        ('lobby-moderate', dict(connection=connection, subject='host', kind='ban_subject', operation_id='moderate')),
    ]:
        assert call(action, body) == (403, {'code': 'action_denied', 'message': 'action_denied'}), action
    assert call('lobby-snapshot', dict(connection=admitted['host']['connection']))[0] == 200
    manage = dict(backend_authorization='Bearer ' + a['secret'],
                  request=dict(room=room, session=selected['session'], action='snapshot', operation_id='manage'))
    assert call('room-manage', {**manage, 'request': {**manage['request'], 'actor': 'guest'}})[1]['code'] == 'action_denied'
    assert call('room-manage', {**manage, 'request': {**manage['request'], 'actor': 'host'}})[0] == 200
    for actions in (['subscribe', 'moderate_hands'], ['subscribe', 'manage_data']):
        assert grant(call, a, room, 'guest', role='guest', actions=actions)[1]['code'] == 'action_denied'
    assert grant(call, a, room, 'guest', role='guest',
                 actions=['subscribe', 'capture_video', 'capture_transcription'])[0] == 200
    stored = run(lambda: frappe.db.sql(
        'select actions from `tabGrant` where project=%s and subject=%s order by creation desc limit 1',
        (a['project'], 'guest'))[0][0])
    assert json.loads(stored) == ['subscribe']


def test_a_later_grant_cannot_reassert_a_durable_role(control):
    call, accounts = control
    a = accounts['a']
    room, solo = 'restricted-' + uuid.uuid4().hex[:8], 'solo-' + uuid.uuid4().hex[:8]
    assert grant(call, a, room, 'host', role='host', meeting_type='restricted')[1]['admission'] == dict(status='admitted', role='host')
    assert 'admission' not in grant(call, a, room, 'guest', role='guest')[1]
    assert 'admission' not in grant(call, a, room, 'guest', role='member', approved=True)[1]
    assert grant(call, a, room, 'guest', role='host', meeting_type='open')[1]['code'] == 'action_denied'
    assert call('ensure-room', dict(backend_authorization='Bearer ' + a['secret'], request=dict(
        room=solo, operation_id='solo', settings=dict(meeting_type='restricted'))))[0] == 200
    assert 'admission' not in grant(call, a, solo, 'guest', role='guest')[1]
    assert grant(call, a, solo, 'guest', role='host', meeting_type='open')[1]['code'] == 'action_denied'
    state = run(lambda: lobby.load(a['project'], room))
    assert (state['roles']['guest'], state['approved'], state['meeting_type']) == ('guest', [], 'restricted')
    assert run(lambda: lobby.load(a['project'], solo))['meeting_type'] == 'restricted'
    assert 'admission' not in grant(call, a, room, 'guest', role='guest')[1]


def test_a_rotated_credential_stops_working_at_once(control):
    call, accounts = control
    provisioner = dict(provisioner_authorization='Bearer ' + PROVISIONER)
    site = dict(site_uuid=str(uuid.uuid4()), environment='production')
    status, created = call('provisioning-bootstrap', {**provisioner, 'request': dict(site, operation_id='initial', identity_confirmed=True)})
    assert status == 200
    accounts['site'] = dict(project=created['project'])
    old = created['credential']['secret']
    room = 'rotate-' + uuid.uuid4().hex[:8]
    assert session(call, dict(secret=old), room)[0] == 200
    issued = grant(call, dict(secret=old), room, 'alice')[1]
    status, rotated = call('provisioning-rotate', {**provisioner, 'request': dict(
        site, operation_id='rotate-1', identity_confirmed=True, expected_credential=created['credential_hash'])})
    assert status == 200
    new = rotated['credential']['secret']
    assert new != old
    routes = [
        ('ensure-session', dict(request=dict(room=room, operation_id='ensure'))),
        ('get-session', dict(request=dict(room=room))),
        ('issue-grant', dict(request=dict(room=room, subject='alice'))),
        ('moderate', dict(request=dict(kind='spotlight', room=room, subject=None, operation_id='spot'))),
        ('webhook-configure', dict(request=dict(url='https://rotated.invalid/hook', secret='s' * 40))),
        ('room', dict(project=created['project'], room=room)),
        ('operation', dict(operation_id='spot')),
    ]
    for action, body in routes:
        assert call(action, dict(backend_authorization='Bearer ' + old, **body)) == (
            403, {'code': 'invalid_credentials', 'message': 'invalid_credentials'}), action
        assert call(action, dict(backend_authorization='Bearer ' + new, **body))[0] == 200, action
    assert call('inspect-grant', dict(token=issued['token'], project=created['project'], room=room))[0] == 200
    assert call('provisioning-revoke', {**provisioner, 'request': site})[0] == 200
    assert session(call, dict(secret=new), room)[1]['code'] == 'invalid_credentials'
    assert session(call, accounts['b'], 'other', 'other')[0] == 200
