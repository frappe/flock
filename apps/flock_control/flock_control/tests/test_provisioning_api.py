"""Provisioning API contract: Suite Cloud provisions site projects over control HTTP."""
import hashlib
import io
import json
import os
import uuid
import pytest
import frappe
from .test_join_concurrency import connect

PROVISIONER = 'flpv_test-suite-cloud'
FLEET = 'provisioning-test-fleet-' + '0' * 16


@pytest.fixture
def api(tmp_path, monkeypatch):
    (tmp_path / 'fleet-secret').write_text(FLEET)
    (tmp_path / 'provisioners.json').write_text(json.dumps({'suite-cloud': hashlib.sha256(PROVISIONER.encode()).hexdigest()}))
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    from flock_control.api import application
    site = dict(site_uuid=str(uuid.uuid4()), environment='fixture-production')

    def call(action, request, token=PROVISIONER, fleet=FLEET):
        payload = json.dumps(dict(provisioner_authorization='Bearer ' + token, request=request)).encode()
        status = []
        output = application(dict(HTTP_AUTHORIZATION='Bearer ' + fleet, HTTP_X_FLOCK_PROTOCOL='1',
            REQUEST_METHOD='POST', PATH_INFO='/internal/v1/provisioning-' + action,
            CONTENT_LENGTH=str(len(payload)), **{'wsgi.input': io.BytesIO(payload)}),
            lambda value, headers: status.append(value))
        return int(status[0].split()[0]), json.loads(b''.join(output))

    yield call, site
    connect()
    from .provisioning_fixtures import cleanup
    cleanup([site['site_uuid']])
    frappe.destroy()


def backend_project(secret):
    connect()
    from flock_control.authority.grants import backend
    try:
        return backend('Bearer ' + secret)
    finally:
        frappe.destroy()


def test_bootstrap_returns_the_secret_once_and_replays_without_it(api):
    call, site = api
    status, first = call('bootstrap', dict(site, operation_id='initial', identity_confirmed=True, hostname='a.example'))
    assert status == 200 and first['output_state'] == 'created'
    credential = first['credential']
    assert credential['id'] == first['project']
    assert hashlib.sha256(credential['secret'].encode()).hexdigest() == first['credential_hash']
    assert backend_project(credential['secret']) == first['project']
    status, again = call('bootstrap', dict(site, operation_id='initial', identity_confirmed=True))
    assert status == 200 and again['output_state'] == 'not_replayed' and 'credential' not in again
    assert again['project'] == first['project']
    status, other = call('bootstrap', dict(site, operation_id='second', identity_confirmed=True))
    assert other['project'] == first['project'] and 'credential' not in other
    status, described = call('describe', site)
    assert status == 200 and described['project'] == first['project'] and described['status'] == 'active'
    assert 'secret' not in json.dumps(described)


def test_bootstrap_requires_identity_confirmation(api):
    call, site = api
    status, result = call('bootstrap', dict(site, operation_id='initial'))
    assert (status, result['code']) == (403, 'identity_confirmation_required')


def test_rotate_compares_the_current_credential_and_revokes_it(api):
    call, site = api
    _, first = call('bootstrap', dict(site, operation_id='initial', identity_confirmed=True))
    status, stale = call('rotate', dict(site, operation_id='rotate-1', identity_confirmed=True, expected_credential='0' * 64))
    assert (status, stale['code']) == (403, 'credential_conflict')
    status, rotated = call('rotate', dict(site, operation_id='rotate-2', identity_confirmed=True,
                                          expected_credential=first['credential_hash']))
    assert status == 200 and rotated['project'] == first['project']
    assert backend_project(rotated['credential']['secret']) == first['project']
    from flock_control.authority.operations import ControlError
    with pytest.raises(ControlError, match='invalid_credentials'):
        backend_project(first['credential']['secret'])
    status, replay = call('rotate', dict(site, operation_id='rotate-2', identity_confirmed=True,
                                         expected_credential=first['credential_hash']))
    assert status == 200 and replay['output_state'] == 'not_replayed' and 'credential' not in replay
    status, revoked = call('revoke', site)
    assert status == 200 and revoked['status'] == 'credentials_revoked'
    with pytest.raises(ControlError, match='invalid_credentials'):
        backend_project(rotated['credential']['secret'])
    status, recovered = call('rotate', dict(site, operation_id='recover-1', identity_confirmed=True,
                                            expected_credential=rotated['credential_hash']))
    assert status == 200 and backend_project(recovered['credential']['secret']) == first['project']


def test_contended_site_answers_busy_before_the_gateway_times_out(api):
    call, site = api
    import threading
    import time
    from flock_control import provisioning as p
    held, release = threading.Event(), threading.Event()
    def hold():
        connect()
        key = 'jb-site:' + p._identity(**site)[:56]
        frappe.db.sql('select get_lock(%s, 1)', key)
        held.set(); release.wait(10)
        frappe.db.sql('select release_lock(%s)', key)
        frappe.destroy()
    holder = threading.Thread(target=hold); holder.start()
    try:
        held.wait(10)
        started = time.monotonic()
        status, result = call('bootstrap', dict(site, operation_id='initial', identity_confirmed=True))
        assert (status, result['code']) == (403, 'provisioning_busy')
        assert time.monotonic() - started < 4.5
    finally:
        release.set(); holder.join()


def test_unexpected_failure_logs_neither_token_nor_request(api, monkeypatch, capsys):
    call, site = api
    from flock_control import provisioning as p
    def fail(**kw):
        raise RuntimeError(PROVISIONER + json.dumps(kw))
    monkeypatch.setattr(p, 'issue', fail)
    status, result = call('bootstrap', dict(site, operation_id='initial', identity_confirmed=True, label='secret-label'))
    assert (status, result) == (500, dict(code='control_unavailable'))
    output = capsys.readouterr()
    assert 'Processing error RuntimeError' in output.out
    for text in (PROVISIONER, 'secret-label', site['site_uuid']):
        assert text not in output.out + output.err


def test_only_a_provisioner_credential_reaches_provisioning(api):
    call, site = api
    _, first = call('bootstrap', dict(site, operation_id='initial', identity_confirmed=True))
    secret = first['credential']['secret']
    for token in [secret, 'flpv_' + secret, FLEET, '']:
        status, result = call('describe', site, token=token)
        assert (status, result['code']) == (403, 'invalid_provisioner_credentials')
    status, result = call('describe', site, fleet='wrong')
    assert (status, result['code']) == (403, 'invalid_fleet_credentials')
    status, result = call('describe', dict(site, project=first['project']))
    assert (status, result['code']) == (403, 'invalid_request')
    for action, extra in [('describe', dict(operation_id='x')), ('revoke', dict(label='x')),
                          ('bootstrap', dict(operation_id='initial', identity_confirmed=True, expected_credential=''))]:
        status, result = call(action, dict(site, **extra))
        assert (status, result['code']) == (403, 'invalid_request')
    status, result = call('describe', site, token='flpv_\u00e9')
    assert (status, result['code']) == (403, 'invalid_provisioner_credentials')
    from flock_control.authority.operations import ControlError
    with pytest.raises(ControlError, match='invalid_credentials'):
        backend_project(PROVISIONER)
    status, result = call('delete', site)
    assert (status, result['code']) == (403, 'invalid_request')


def test_missing_provisioners_file_refuses_everyone(api):
    call, site = api
    os.unlink(os.path.join(os.environ['FLOCK_DATA_DIR'], 'provisioners.json'))
    status, result = call('describe', site)
    assert (status, result['code']) == (403, 'invalid_provisioner_credentials')


def test_issued_provisioner_token_is_kept_only_as_a_hash(tmp_path, monkeypatch):
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    from flock_control import provisioning as p
    receipt = p.issue_provisioner('suite-cloud', str(tmp_path / 'private'), 'suite-cloud.json')
    token = json.loads(open(receipt['output_file']).read())['token']
    stored = (tmp_path / 'provisioners.json').read_text()
    assert token not in stored and token not in json.dumps(receipt)
    assert oct(os.stat(tmp_path / 'provisioners.json').st_mode & 0o777) == '0o600'
    (tmp_path / 'fleet-secret').write_text(FLEET)
    from flock_control.authority.operations import ControlError
    assert p.authenticate('Bearer ' + token) == 'suite-cloud'
    for identity in (None, '', 'Suite-Cloud'):
        with pytest.raises(ControlError, match='invalid_provisioner'):
            p.revoke_provisioner(identity)
    assert p.authenticate('Bearer ' + token) == 'suite-cloud'
    p.revoke_provisioner('suite-cloud')
    from flock_control.authority.operations import ControlError
    with pytest.raises(ControlError, match='invalid_provisioner_credentials'):
        p.authenticate('Bearer ' + token)


def test_ping_names_the_provisioner(api):
    call, _ = api
    assert call('ping', {}) == (200, dict(provisioner='suite-cloud'))
    status, result = call('ping', dict(site_uuid='x'))
    assert (status, result['code']) == (403, 'invalid_request')


def test_suspend_resume_and_archive_a_project(api):
    call, site = api
    from flock_control.authority.operations import ControlError
    _, first = call('bootstrap', dict(site, operation_id='initial', identity_confirmed=True))
    secret = first['credential']['secret']
    for _ in range(2):
        assert call('suspend', site) == (200, dict(project=first['project'], status='suspended'))
    with pytest.raises(ControlError, match='project_suspended'):
        backend_project(secret)
    assert call('describe', site)[1]['status'] == 'suspended'
    status, rotated = call('rotate', dict(site, operation_id='rotate-1', identity_confirmed=True,
                                          expected_credential=first['credential_hash']))
    assert status == 200
    secret = rotated['credential']['secret']
    with pytest.raises(ControlError, match='project_suspended'):
        backend_project(secret)
    assert call('resume', site) == (200, dict(project=first['project'], status='active'))
    assert backend_project(secret) == first['project']
    assert call('archive', site) == (200, dict(project=first['project'], status='archived'))
    with pytest.raises(ControlError, match='invalid_credentials'):
        backend_project(secret)
    for action in ('resume', 'suspend'):
        status, result = call(action, site)
        assert (status, result['code']) == (403, 'project_archived')
    assert call('archive', site)[0] == 200
    status, result = call('rotate', dict(site, operation_id='rotate-2', identity_confirmed=True,
                                         expected_credential=rotated['credential_hash']))
    assert (status, result['code']) == (403, 'project_inactive')


def test_status_actions_need_a_known_site(api):
    call, site = api
    for action in ('suspend', 'resume', 'archive'):
        status, result = call(action, site)
        assert (status, result['code']) == (403, 'mapping_not_found')
