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

FLEET, PROVISIONER = 'security-invariants-fleet-' + '0' * 16, 'flpv_security-invariants'


def run(fn):
    connect()
    try:
        out = fn()
        frappe.db.commit()
        return out
    finally:
        frappe.destroy()


def bearer(account):
    return {'backend_authorization': 'Bearer ' + account['secret']}


def session(call, account, room, operation_id='ensure'):
    return call('ensure-session', {**bearer(account), 'request': {'room': room, 'operation_id': operation_id}})


def grant(call, account, room, subject, **extra):
    return call('issue-grant', {**bearer(account), 'request': {'room': room, 'subject': subject, **extra}})


def publish(account, selected, storage):
    gateway, worker, cid, src = (uuid.uuid4().hex for _ in range(4))
    body = dict(run=cid, gateway=gateway, project=account['project'], room=selected['room'],
                session=selected['session'], outputs=dict(video=True, transcription=True),
                recording_url='ws://127.0.0.1:8300/signal', title='standup')
    run(lambda: recording.dispatch('claim', dict(pool='recording', worker=worker)))
    run(lambda: capture.dispatch('start', body))
    run(lambda: capture.dispatch('append', dict(body, source=src, start_ms=0, speaker_id='alice',
                                                speaker_name='Alice', pcm='0100' * 2400)))
    attempt = run(lambda: recording.dispatch('claim', dict(pool='recording', worker=worker)))
    run(lambda: recording.dispatch('attach', dict(attempt, gateway=gateway)))
    run(lambda: recording.dispatch('ready', attempt))
    (storage / 'recordings' / cid).mkdir(parents=True)
    (storage / 'recordings' / cid / (attempt['attempt'] + '.mp4')).write_bytes(b'artifact')
    run(lambda: recording.dispatch('finish', dict(attempt, duration_ms=1000)))
    run(lambda: capture.dispatch('stop', dict(body, reason='host_stop')))
    job = run(lambda: capture.dispatch('claim', dict(pool=capture.POOL)))
    run(lambda: capture.dispatch('checkpoint', dict(job, source=src, text='Good morning.')))
    run(lambda: capture.dispatch('finish', job))
    return cid


@pytest.fixture
def control(tmp_path, monkeypatch):
    (tmp_path / 'fleet-secret').write_text(FLEET)
    (tmp_path / 'provisioners.json').write_text(json.dumps({'security': hashlib.sha256(PROVISIONER.encode()).hexdigest()}))
    for k, v in [('FLOCK_DATA_DIR', str(tmp_path)), ('FLOCK_RECORDING_REALM', uuid.uuid4().hex),
                 ('FLOCK_RECORDING_MIN_FREE_BYTES', '0'), ('FLOCK_TRANSCRIPTION_MIN_FREE_BYTES', '0')]:
        monkeypatch.setenv(k, v)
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
        payload, status = json.dumps(body).encode(), []
        out = application(dict(HTTP_AUTHORIZATION='Bearer ' + fleet, HTTP_X_FLOCK_PROTOCOL='1',
                               REQUEST_METHOD='POST', PATH_INFO='/internal/v1/' + action,
                               CONTENT_LENGTH=str(len(payload)), **{'wsgi.input': io.BytesIO(payload)}),
                          lambda value, _h: status.append(value))
        return int(status[0].split()[0]), json.loads(b''.join(out))

    yield call, accounts
    run(lambda: [delete_project_rows(a['project']) for a in accounts.values()])


def test_a_project_credential_cannot_reach_another_project(control, tmp_path):
    call, accounts = control
    a, b, room = accounts['a'], accounts['b'], 'room-' + uuid.uuid4().hex[:8]
    selected = session(call, a, room)[1]
    issued = grant(call, a, room, 'alice')[1]
    hook = dict(url='https://alpha.invalid/hook', secret='s' * 40)
    assert call('webhook-configure', {**bearer(a), 'request': hook})[0] == 200
    cid = publish(a, selected, tmp_path)
    for route in ('transcription-artifact', 'recording-artifact'):
        assert call(route, {**bearer(a), 'request': dict(capture=cid)})[0] == 200
    refused = [
        ('issue-grant', dict(request=dict(room=room, subject='alice', project=a['project'])), 403, 'scope_mismatch'),
        ('moderate', dict(request=dict(kind='ban_subject', room=room, subject='alice', operation_id='foreign')), 404, 'not_found'),
        ('room-policy', dict(request=dict(room=room, session=selected['session'])), 404, 'not_found'),
        ('room-manage', dict(request=dict(room=room, session=selected['session'], actor='alice', action='snapshot')), 404, 'not_found'),
        ('end-session', dict(request=dict(room=room, session=selected['session'], operation_id='foreign')), 404, 'not_found'),
        ('get-session', dict(request=dict(room=room)), 404, 'not_found'),
        ('room', dict(project=a['project'], room=room), 403, 'scope_mismatch'),
        ('operation', dict(operation_id='ensure'), 404, 'not_found'),
        ('transcription-artifact', dict(request=dict(capture=cid)), 404, 'not_found'),
        ('recording-artifact', dict(request=dict(capture=cid)), 404, 'not_found'),
        ('recording-delete', dict(request=dict(capture=cid)), 404, 'not_found'),
        ('issue-grant', dict(backend_authorization='Bearer ' + issued['token'], request=dict(room=room, subject='eve')), 403, 'invalid_credentials'),
        ('provisioning-limits', dict(provisioner_authorization='Bearer ' + b['secret'], request=dict(
            site_uuid=str(uuid.uuid4()), environment='production', limits=dict(max_room_participants=1))), 403, 'invalid_provisioner_credentials'),
    ]
    for action, body, expected_status, code in refused:
        st, res = call(action, {**bearer(b), **body})
        assert (st, res['code']) == (expected_status, code), action
    assert call('webhook-configure', {**bearer(b), 'request': dict(url='https://beta.invalid/hook', secret='s' * 40)})[0] == 200
    assert run(lambda: frappe.db.get_value('Webhook Subscription', a['project'], 'url')) == hook['url']
    assert run(lambda: frappe.db.get_value('Webhook Subscription', b['project'], 'url')) == 'https://beta.invalid/hook'
    assert session(call, a, room)[1]['status'] == 'active'
    assert grant(call, b, room, 'alice')[1]['project'] == b['project']


def test_a_participant_grant_cannot_cross_projects(control):
    call, accounts = control
    a, b = accounts['a'], accounts['b']
    room, other = 'room-' + uuid.uuid4().hex[:8], 'other-' + uuid.uuid4().hex[:8]
    for acct, r, op in ((a, room, 'e1'), (a, other, 'e2'), (b, room, 'e3')):
        assert session(call, acct, r, op)[0] == 200
    issued = grant(call, a, room, 'alice')[1]
    for action, body in [
        ('inspect-grant', dict(project=b['project'], room=room)),
        ('consume-grant', dict(project=b['project'], room=room, protocol=1)),
        ('admit', dict(project=b['project'], room=room, protocol=1, generation='owner')),
        ('lobby-enter', dict(project=b['project'], room=room)),
        ('inspect-grant', dict(project=a['project'], room=other)),
        ('consume-grant', dict(project=a['project'], room=other, protocol=1)),
    ]:
        assert call(action, dict(token=issued['token'], **body))[1]['code'] == 'scope_mismatch', action
    assert call('inspect-grant', dict(token=issued['token'], project=a['project'], room=room))[0] == 200
    assert run(lambda: frappe.db.count('Connection Intent', {'project': ['in', [a['project'], b['project']]]})) == 0


def test_a_consumed_grant_cannot_be_replayed(control):
    call, accounts = control
    a, room = accounts['a'], 'room-' + uuid.uuid4().hex[:8]
    selected = session(call, a, room)[1]
    assert call('lease', dict(project=a['project'], session=selected['session'], generation='owner', node_id='n', worker_id='w'))[0] == 200
    proof = dict(token=grant(call, a, room, 'alice')[1]['token'], project=a['project'], room=room, protocol=1, generation='owner')
    status, claims = call('admit', dict(proof, operation_id='admit-1'))
    assert status == 200
    for action, body in [('admit', dict(operation_id='admit-2')), ('lobby-enter', {}), ('consume-grant', dict(operation_id='consume-1'))]:
        assert call(action, {**proof, **body})[1]['code'] == 'grant_replayed', action
    renewal = dict(token=grant(call, a, room, 'alice')[1]['token'], project=a['project'], room=room,
                   protocol=1, renew_connection=claims['connection'])
    assert call('consume-grant', dict(renewal, operation_id='renew-1'))[0] == 200
    for extra in (dict(operation_id='renew-2'), dict(operation_id='renew-3', renew_connection='other')):
        assert call('consume-grant', {**renewal, **extra})[1]['code'] == 'grant_replayed', extra
    assert run(lambda: frappe.db.count('Connection Intent', {'project': a['project']})) == 1


def test_a_guest_connection_cannot_use_host_authority(control):
    call, accounts = control
    a, room = accounts['a'], 'room-' + uuid.uuid4().hex[:8]
    selected = session(call, a, room)[1]
    assert call('lease', dict(project=a['project'], session=selected['session'], generation='owner', node_id='n', worker_id='w'))[0] == 200
    admitted = {}
    for role in ('host', 'guest'):
        issued = grant(call, a, room, role, role=role)[1]
        st, claims = call('admit', dict(token=issued['token'], project=a['project'], room=room, protocol=1,
                                        generation='owner', operation_id='admit-' + role))
        assert st == 200
        admitted[role] = claims
    conn = admitted['guest']['connection']
    for action, body in [
        ('lobby-snapshot', dict(connection=conn)),
        ('lobby-decide', dict(connection=conn, decision='admit', entries=[dict(id='x', revision='y')], operation_id='d')),
        ('lobby-role', dict(connection=conn, subject='host', role='cohost', operation_id='r')),
        ('lobby-moderate', dict(connection=conn, subject='host', kind='ban_subject', operation_id='m')),
    ]:
        assert call(action, body) == (403, {'code': 'action_denied', 'message': 'action_denied'}), action
    assert call('lobby-snapshot', dict(connection=admitted['host']['connection']))[0] == 200
    manage = dict(room=room, session=selected['session'], action='snapshot', operation_id='manage')
    assert call('room-manage', {**bearer(a), 'request': dict(manage, actor='guest')})[1]['code'] == 'action_denied'
    assert call('room-manage', {**bearer(a), 'request': dict(manage, actor='host')})[0] == 200
    for actions in (['subscribe', 'moderate_hands'], ['subscribe', 'manage_data']):
        assert grant(call, a, room, 'guest', role='guest', actions=actions)[1]['code'] == 'action_denied'
    assert grant(call, a, room, 'guest', role='guest', actions=['subscribe', 'capture_video', 'capture_transcription'])[0] == 200
    stored = run(lambda: frappe.db.sql(
        'select actions from `tabGrant` where project=%s and subject=%s order by creation desc limit 1',
        (a['project'], 'guest'))[0][0])
    assert json.loads(stored) == ['subscribe']


def test_a_later_grant_cannot_reassert_a_durable_role(control):
    call, accounts = control
    a, room, solo = accounts['a'], 'restricted-' + uuid.uuid4().hex[:8], 'solo-' + uuid.uuid4().hex[:8]
    assert grant(call, a, room, 'host', role='host', meeting_type='restricted')[1]['admission'] == dict(status='admitted', role='host')
    assert 'admission' not in grant(call, a, room, 'guest', role='guest')[1]
    assert 'admission' not in grant(call, a, room, 'guest', role='member', approved=True)[1]
    assert grant(call, a, room, 'guest', role='host', meeting_type='open')[1]['code'] == 'action_denied'
    assert call('ensure-room', {**bearer(a), 'request': dict(room=solo, operation_id='solo', settings=dict(meeting_type='restricted'))})[0] == 200
    assert 'admission' not in grant(call, a, solo, 'guest', role='guest')[1]
    assert grant(call, a, solo, 'guest', role='host', meeting_type='open')[1]['code'] == 'action_denied'
    state = run(lambda: lobby.load(a['project'], room))
    assert (state['roles']['guest'], state['approved'], state['meeting_type']) == ('guest', [], 'restricted')
    assert run(lambda: lobby.load(a['project'], solo))['meeting_type'] == 'restricted'


def test_a_rotated_credential_stops_working_at_once(control):
    call, accounts = control
    prov, site = {'provisioner_authorization': 'Bearer ' + PROVISIONER}, dict(site_uuid=str(uuid.uuid4()), environment='production')
    created = call('provisioning-bootstrap', {**prov, 'request': dict(site, operation_id='init', identity_confirmed=True)})[1]
    accounts['site'] = dict(project=created['project'])
    old, room = created['credential']['secret'], 'rotate-' + uuid.uuid4().hex[:8]
    assert session(call, dict(secret=old), room)[0] == 200
    issued = grant(call, dict(secret=old), room, 'alice')[1]
    new = call('provisioning-rotate', {**prov, 'request': dict(
        site, operation_id='rot', identity_confirmed=True, expected_credential=created['credential_hash'])})[1]['credential']['secret']
    assert new != old
    for action, body in [
        ('ensure-session', dict(request=dict(room=room, operation_id='ensure'))),
        ('get-session', dict(request=dict(room=room))),
        ('issue-grant', dict(request=dict(room=room, subject='alice'))),
        ('moderate', dict(request=dict(kind='spotlight', room=room, subject=None, operation_id='spot'))),
        ('webhook-configure', dict(request=dict(url='https://rotated.invalid/hook', secret='s' * 40))),
        ('room', dict(project=created['project'], room=room)),
        ('operation', dict(operation_id='spot')),
    ]:
        assert call(action, dict(backend_authorization='Bearer ' + old, **body)) == (403, {'code': 'invalid_credentials', 'message': 'invalid_credentials'}), action
        assert call(action, dict(backend_authorization='Bearer ' + new, **body))[0] == 200, action
    assert call('inspect-grant', dict(token=issued['token'], project=created['project'], room=room))[0] == 200
    assert call('provisioning-revoke', {**prov, 'request': site})[0] == 200
    assert session(call, dict(secret=new), room)[1]['code'] == 'invalid_credentials'
    assert session(call, accounts['b'], 'other', 'other')[0] == 200


def test_wave2_control_hardening_invariants(control, tmp_path, monkeypatch):
    from flock_control.authority import node_access, nodes
    call, accounts = control
    a, b = accounts['a'], accounts['b']
    monkeypatch.setenv('FLOCK_MEDIA_NODES', '1')
    (tmp_path / 'processing-workers').mkdir(exist_ok=True)
    tx_secret = secrets.token_hex(32)
    (tmp_path / 'processing-workers' / 'transcription').write_text(tx_secret)
    n1, n2 = 'secn1-' + uuid.uuid4().hex[:6], 'secn2-' + uuid.uuid4().hex[:6]
    prev_active = run(lambda: frappe.get_all('Media Node', filters=dict(status='Active'), pluck='name'))
    run(lambda: frappe.db.sql("update `tabMedia Node` set status='Retired' where status='Active'"))
    s1 = run(lambda: node_access.issue_secret(n1)['secret'])
    s2 = run(lambda: node_access.issue_secret(n2)['secret'])
    try:
        assert call('node-heartbeat', dict(node=n1, signaling_url='wss://n1.invalid/signal', participants=0, workers=1, release='r'), fleet=s1)[0] == 200
        assert call('node-heartbeat', dict(node=n2, signaling_url='wss://n2.invalid/signal', participants=0, workers=1, release='r'), fleet=s2)[0] == 200
        assert call('node-heartbeat', dict(node=n1, signaling_url='wss://evil.invalid/signal', participants=0, workers=1, release='r'), fleet=s1)[1]['code'] == 'scope_mismatch'
        assert call('node-heartbeat', dict(node=n1, signaling_url='wss://n1.invalid/signal', participants=0, workers=1_000_000, release='r'), fleet=s1)[1]['code'] == 'invalid_request'

        room = 'w2-' + uuid.uuid4().hex[:8]
        issued = grant(call, a, room, 'host', role='host')[1]
        owner, owner_s = (n1, s1) if 'n1.invalid' in issued['signaling_url'] else (n2, s2)
        other, other_s = (n2, s2) if owner == n1 else (n1, s1)
        assert call('lease', dict(project=a['project'], session=issued['session'], generation='g1', node_id=owner, worker_id='1', shard_id='0', cohort_id='g1', execution_protocol=2), fleet=owner_s)[0] == 200
        adm = call('admit', dict(token=issued['token'], project=a['project'], room=room, protocol=1, generation='g1', operation_id='ad1'), fleet=owner_s)[1]

        op_rows = run(lambda: frappe.db.sql('select result from tabOperation where project=%s', a['project']))
        assert not any(issued['token'] in (row[0] or '') for row in op_rows)

        run(lambda: recording.dispatch('claim', dict(pool='recording', worker=uuid.uuid4().hex)))
        assert call('transcription-start', dict(
            run=uuid.uuid4().hex, gateway=uuid.uuid4().hex, project=a['project'], room=room, session=issued['session'],
            outputs=dict(video=True, transcription=False), recording_url='ws://127.0.0.1:8020/signal',
            connection=adm['connection'], generation='g1', title='t'), fleet=owner_s)[1]['code'] == 'invalid_recording_gateway'

        assert call('processing-claim', dict(pool='transcription'), fleet=tx_secret)[1]['code'] == 'invalid_processing_request'

        assert call('usage-checkpoints', dict(checkpoints=[dict(
            project=a['project'], connection=adm['connection'], execution_generation='g1', source_id='s-rec', boot_id='b1',
            leg_type='recording', sequence='1', cumulative='100', window_start='2026-12-26 00:00:00', window_end='2026-12-26 00:00:01')]), fleet=owner_s)[1]['code'] == 'scope_mismatch'

        from datetime import UTC, datetime
        now_utc = datetime.now(UTC).replace(tzinfo=None, microsecond=0)
        ts = str(now_utc)
        delayed_burst = dict(
            project=a['project'], connection=adm['connection'], execution_generation='g1',
            source_id='cap-burst', boot_id='b1', leg_type='caption', sequence='1',
            cumulative='105600', window_start=ts, window_end=ts)
        assert call('usage-checkpoints', dict(checkpoints=[delayed_burst]), fleet=owner_s)[1]['results'][0]['accepted'] is True
        caption_batch = [dict(
            project=a['project'], connection=adm['connection'], execution_generation='g1',
            source_id=f'cap-{i}', boot_id='b1', leg_type='caption', sequence='1',
            cumulative='200000', window_start=ts, window_end=ts) for i in range(6)]
        cap_res = call('usage-checkpoints', dict(checkpoints=caption_batch), fleet=owner_s)[1]
        assert cap_res.get('error', {}).get('code') == 'usage_rate_exceeded'
        assert len(cap_res['results']) < len(caption_batch)
        octet_bomb = dict(
            project=a['project'], connection=adm['connection'], execution_generation='g1',
            source_id='oct-bomb', boot_id='b1', leg_type='direct', sequence='1',
            cumulative=str(2**60), window_start=ts, window_end=ts)
        octet_res = call('usage-checkpoints', dict(checkpoints=[octet_bomb]), fleet=owner_s)[1]
        assert octet_res.get('error', {}).get('code') == 'usage_rate_exceeded'
        from flock_control.metering.quarantine import quarantine
        assert run(lambda: quarantine(dict(checkpoint=json.dumps(octet_bomb), reason='rate cap test'), 'sec-op'))['disposition'] == 'quarantined'
        follow_up = dict(
            project=a['project'], connection=adm['connection'], execution_generation='g1',
            source_id='oct-ok', boot_id='b1', leg_type='direct', sequence='1',
            cumulative='100', window_start=ts, window_end=ts)
        assert call('usage-checkpoints', dict(checkpoints=[octet_bomb, follow_up]), fleet=owner_s)[1]['results'][1]['accepted'] is True

        run(lambda: nodes.configure(owner, recording_url='wss://rec.example.invalid/signal'))
        assert call('transcription-start', dict(
            run=uuid.uuid4().hex, gateway=uuid.uuid4().hex, project=a['project'], room=room, session=issued['session'],
            outputs=dict(video=True, transcription=False), recording_url='wss://rec.example.invalid/signal',
            connection=adm['connection'], generation='g1', title='t'), fleet=owner_s)[0] == 200

        renew_g = grant(call, a, room, 'u1')[1]
        assert call('consume-grant', dict(
            token=renew_g['token'], project=a['project'], room=room, protocol=1,
            renew_connection={'status': 'active'}, operation_id='op-dict-renew'), fleet=owner_s)[1]['code'] == 'invalid_request'
        assert call('usage-checkpoints', dict(checkpoints=[dict(
            project=b['project'], connection='nonexistent-conn', execution_generation='g1',
            source_id='s1', boot_id='b1', leg_type='direct', sequence='1',
            cumulative='10', window_start=ts, window_end=ts)]), fleet=owner_s)[1]['code'] == 'scope_mismatch'
        assert call('rooms/manage', dict(room=room, session=issued['session'], actor=['!=', 'guest'], action='snapshot'),
                    secret=a['secret'])[1]['code'] == 'invalid_request'
        monkeypatch.setenv('FLOCK_RECORDING_BLOCK_PRIVATE', '1')
        assert call('node-heartbeat', dict(node=owner, signaling_url='ws://127.0.0.1:8020/signal', participants=0, workers=1, release='r'),
                    fleet=owner_s)[1]['code'] == 'invalid_request'
        assert call('processing-start', dict(
            gateway=uuid.uuid4().hex, run=uuid.uuid4().hex, url='wss://169.254.169.254/processing',
            project=a['project'], room=room, session=issued['session']), fleet=owner_s)[1]['code'] == 'invalid_processing_gateway'
        monkeypatch.delenv('FLOCK_RECORDING_BLOCK_PRIVATE', raising=False)
        assert call('release-connection', dict(project=a['project'], connection=adm['connection'], operation_id='rel-1'), fleet=owner_s)[0] == 200
        first_mod = run(lambda: frappe.db.get_value('Connection Intent', adm['connection'], 'modified'))
        run(lambda: frappe.db.sql("update `tabConnection Intent` set modified = DATE_SUB(modified, INTERVAL 10 MINUTE) where name=%s", adm['connection']))
        aged_mod = run(lambda: frappe.db.get_value('Connection Intent', adm['connection'], 'modified'))
        assert call('release-connection', dict(project=a['project'], connection=adm['connection'], operation_id='rel-2'), fleet=owner_s)[0] == 200
        assert run(lambda: frappe.db.get_value('Connection Intent', adm['connection'], 'modified')) == aged_mod
        assert aged_mod != first_mod

        run(lambda: frappe.db.set_value('Project', b['project'], dict(max_room_participants=1, max_concurrent_connections=1, max_turn_allocations=1)))
        rb = 'w2b-' + uuid.uuid4().hex[:8]
        gb1 = grant(call, b, rb, 'u1', endpoint='ep1')[1]
        b_owner, b_s = (n1, s1) if 'n1.invalid' in gb1['signaling_url'] else (n2, s2)
        assert call('lease', dict(project=b['project'], session=gb1['session'], generation='gb1', node_id=b_owner, worker_id='1', shard_id='0', cohort_id='gb1', execution_protocol=2), fleet=b_s)[0] == 200
        assert call('admit', dict(token=gb1['token'], project=b['project'], room=rb, protocol=1, generation='gb1', operation_id='ob1'), fleet=b_s)[0] == 200
        gb_takeover = grant(call, b, rb, 'u1', endpoint='ep1')[1]
        assert call('admit', dict(token=gb_takeover['token'], project=b['project'], room=rb, protocol=1, generation='gb1', operation_id='ob-take'), fleet=b_s)[0] == 200
        assert run(lambda: frappe.db.count('Connection Intent', {'project': b['project'], 'status': 'active'})) == 1
        gb_other_ep = grant(call, b, rb, 'u1', endpoint='ep2')[1]
        assert call('admit', dict(token=gb_other_ep['token'], project=b['project'], room=rb, protocol=1, generation='gb1', operation_id='ob2'), fleet=b_s)[0] == 429

        run(lambda: nodes.set_status(owner, 'Retired'))
        with pytest.raises(Exception, match='node_retired'):
            run(lambda: node_access.issue_secret(owner))
        owner_url = 'wss://n1.invalid/signal' if owner == n1 else 'wss://n2.invalid/signal'
        other_url = 'wss://n2.invalid/signal' if owner == n1 else 'wss://n1.invalid/signal'
        assert call('node-heartbeat', dict(node=owner, signaling_url=owner_url, participants=0, workers=1, release='r'), fleet=owner_s)[1]['code'] == 'invalid_node_credentials'
        assert call('lease', dict(project=a['project'], session=issued['session'], generation='g1', node_id=owner, worker_id='1', shard_id='0', cohort_id='g1', execution_protocol=2), fleet=owner_s)[1]['code'] == 'invalid_node_credentials'
        assert call('node-heartbeat', dict(node=other, signaling_url=other_url, participants=0, workers=1, release='r'), fleet=other_s)[0] == 200

        (tmp_path / 'fleet-secret').write_text('short-secret')
        assert call('health', {}, fleet='short-secret')[1]['code'] == 'invalid_fleet_credentials'
    finally:
        run(lambda: (
            frappe.db.sql('delete from `tabMedia Node` where name in %s', ((n1, n2),)),
            frappe.db.sql("update `tabMedia Node` set status='Active' where name in %s", (tuple(prev_active),)) if prev_active else None,
        ))
