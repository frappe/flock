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
FLEET = 'provisioning-test-fleet'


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
    status, revoked = call('revoke', site)
    assert status == 200 and revoked['status'] == 'credentials_revoked'
    with pytest.raises(ControlError, match='invalid_credentials'):
        backend_project(rotated['credential']['secret'])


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
    assert p.authenticate('Bearer ' + token) == 'suite-cloud'
    p.revoke_provisioner('suite-cloud')
    from flock_control.authority.operations import ControlError
    with pytest.raises(ControlError, match='invalid_provisioner_credentials'):
        p.authenticate('Bearer ' + token)
