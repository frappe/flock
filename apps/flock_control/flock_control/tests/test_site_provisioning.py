"""Operator provisioning contract on real MariaDB and private filesystem."""
import json
import os
import uuid
import pytest
import frappe
from flock_control.authority.operations import ControlError
from .test_join_concurrency import connect, run_concurrent

@pytest.fixture
def operator(tmp_path):
    connect()
    from flock_control import provisioning as p
    identity = dict(site_uuid=str(uuid.uuid4()), environment='fixture-production')
    def call(**kw):
        return p.provision(**identity, operation_id='initial', output_dir=str(tmp_path / 'private'), **kw)
    yield p, identity, call
    from .provisioning_fixtures import cleanup
    cleanup([identity['site_uuid']])
    frappe.destroy()


def test_stable_mapping_no_secret_replay(operator):
    p, identity, call = operator
    first = call(identity_confirmed=True, hostname='first.example', label='Fixture')
    config = json.loads(open(first['output_file']).read())
    assert config['id'] == first['project']
    assert 'secret' not in first
    second = call(hostname='renamed.example', label='Renamed')
    assert second['project'] == first['project']
    assert second['credential_hash'] == first['credential_hash']
    assert second['output_state'] == 'not_replayed'
    assert p.describe(**identity)['hostname'] == 'renamed.example'
    assert frappe.db.count('Backend Credential', {'project': first['project']}) == 1


def test_lost_output_rotation_and_revoked_replay(operator):
    p, identity, call = operator
    first = call(identity_confirmed=True)
    os.unlink(first['output_file'])
    assert call()['output_state'] == 'not_replayed'
    assert not os.path.exists(first['output_file'])
    rotated = p.provision(**identity, operation_id='rotate-1', output_dir=os.path.dirname(first['output_file']),
                          rotate=True, expected_credential=first['credential_hash'], identity_confirmed=True)
    assert rotated['project'] == first['project']
    assert rotated['credential_hash'] != first['credential_hash']
    with pytest.raises(ControlError, match='credential_inactive'):
        call()
    p.revoke(**identity)
    with pytest.raises(ControlError, match='credential_inactive'):
        p.provision(**identity, operation_id='rotate-1', output_dir='unused', rotate=True,
                    expected_credential=first['credential_hash'])
    assert frappe.db.count('Backend Credential', {'project': first['project'], 'status': 'active'}) == 0
    frappe.db.set_value('Project', first['project'], 'status', 'revoked'); frappe.db.commit()
    with pytest.raises(ControlError, match='project_inactive'):
        call()


def test_concurrent_bootstrap_converges(operator, tmp_path):
    p, identity, _call = operator
    frappe.destroy()
    results = run_concurrent([lambda: p.provision(**identity, operation_id='initial',
        output_dir=str(tmp_path/'private'), identity_confirmed=True) for _ in range(4)])
    connect()
    assert all(status == 'ok' for status, _ in results)
    assert len({result['project'] for _, result in results}) == 1
    assert sum(result['output_state'] == 'created' for _, result in results) == 1
    assert frappe.db.count('Backend Credential', {'project': results[0][1]['project']}) == 1


@pytest.mark.parametrize('bad', ['../escape', 'symlink', 'permissions', 'occupied'])
def test_unsafe_output_rolls_back_without_mapping(operator, tmp_path, bad):
    p, identity, call = operator
    directory = tmp_path/'private'
    if bad == 'symlink':
        directory.symlink_to(tmp_path, target_is_directory=True)
    elif bad == 'permissions':
        directory.mkdir(mode=0o755)
        directory.chmod(0o755)
    elif bad == 'occupied':
        directory.mkdir(mode=0o700)
        (directory/'backend.json').symlink_to(tmp_path/'absent')
    with pytest.raises((ControlError, OSError)):
        call(identity_confirmed=True, **({'output_name': bad} if bad == '../escape' else {}))
    assert not frappe.db.exists('Site Project', p._identity(**identity))


def test_file_publish_failure_retains_mapping_requires_rotation(operator, monkeypatch):
    p, identity, call = operator
    def fail(*args):
        raise OSError('injected publication failure')
    with monkeypatch.context() as patch:
        patch.setattr(p, '_publish', fail)
        with pytest.raises(OSError):
            call(identity_confirmed=True)
    mapping = p.describe(**identity)
    assert mapping['status'] == 'active'
    assert call()['credential_hash'] == mapping['credential_hash']
    assert call()['output_state'] == 'not_replayed'


def test_commit_failure_no_file_or_abandoned_project(operator, monkeypatch, tmp_path):
    p, identity, call = operator
    with monkeypatch.context() as patch:
        def fail():
            raise RuntimeError('injected commit failure')
        patch.setattr(frappe.db, 'commit', fail)
        with pytest.raises(RuntimeError):
            call(identity_confirmed=True)
    assert not frappe.db.exists('Site Project', p._identity(**identity))
    assert list((tmp_path/'private').iterdir()) == []
    assert call(identity_confirmed=True)['output_state'] == 'created'


def test_site_environment_isolation_and_credentials(operator, tmp_path):
    from flock_control.authority import sessions, grants
    from flock_control.authority.operations import ControlError
    p, identity, call = operator
    a = call(identity_confirmed=True)
    b = p.provision(site_uuid=identity['site_uuid'], environment='fixture-staging', operation_id='initial',
                    output_dir=str(tmp_path/'staging'), identity_confirmed=True)
    c = p.provision(site_uuid=identity['site_uuid'], environment='fixture-clone', operation_id='initial',
                    output_dir=str(tmp_path/'clone'), identity_confirmed=True)
    assert len({a['project'], b['project'], c['project']}) == 3
    configs = [json.loads(open(x['output_file']).read()) for x in [a,b]]
    for item, other in [(configs[0],configs[1]), (configs[1],configs[0])]:
        project = grants.backend('Bearer '+item['secret'])
        selected = sessions.ensure(project, dict(room='same-room', operation_id='ensure'))
        grant = grants.issue(project, dict(room='same-room', subject='alice', session=selected['session']))
        with pytest.raises(ControlError, match='project/room'):
            grants.issue(project, dict(room='same-room', subject='alice', project=other['id']))
        with pytest.raises(ControlError):
            grants.consume(dict(token=grant['token'], project=other['id'], room='same-room', protocol=1))
        assert grants.consume(dict(token=grant['token'], project=project, room='same-room', protocol=1))['session'] == selected['session']
    for item in [a,b,c]:
        assert os.stat(item['output_file']).st_mode & 0o777 == 0o600
        assert os.stat(os.path.dirname(item['output_file'])).st_mode & 0o777 == 0o700


@pytest.mark.parametrize('values', [dict(site_uuid='NOT-UUID'),dict(environment='Production'),dict(environment='../prod'),dict(label='x'*121),dict(hostname='https://site.example')])
def test_canonical_bounded_inputs(operator, tmp_path, values):
    p, identity, _ = operator
    from flock_control.authority.operations import ControlError
    with pytest.raises(ControlError):
        p.provision(**{**identity, **values}, operation_id='initial', output_dir=str(tmp_path/'private'), identity_confirmed=True)


def test_rotation_compare_replay_and_conflict(operator, tmp_path):
    p, identity, call = operator
    from flock_control.authority.operations import ControlError
    first = call(identity_confirmed=True)
    request = dict(**identity, operation_id='rotation', rotate=True, identity_confirmed=True,
                   expected_credential=first['credential_hash'], output_dir=str(tmp_path/'rotated'))
    second = p.provision(**request)
    assert p.provision(**request)['credential_hash'] == second['credential_hash']
    with pytest.raises(ControlError, match='operation_conflict'):
        p.provision(**{**request, 'expected_credential': second['credential_hash']})
    with pytest.raises(ControlError, match='credential_conflict'):
        p.provision(**{**request, 'operation_id': 'stale'})
    assert frappe.db.count('Backend Credential', {'project':first['project'], 'status':'active'}) == 1


def test_private_file_write_failure_rolls_back(operator, monkeypatch, tmp_path):
    p, identity, call = operator
    def fail(*args):
        raise OSError('injected disk failure')
    with monkeypatch.context() as patch:
        patch.setattr(p.os, 'fsync', fail)
        with pytest.raises(OSError):
            call(identity_confirmed=True)
    assert not frappe.db.exists('Site Project', p._identity(**identity))
    assert list((tmp_path/'private').iterdir()) == []


def test_clone_identity_attestation_and_occupied_output(operator, tmp_path):
    p, identity, call = operator
    from flock_control.authority.operations import ControlError
    with pytest.raises(ControlError, match='identity_confirmation_required'):
        call()
    first = call(identity_confirmed=True)
    with pytest.raises(ControlError, match='output_exists'):
        p.provision(site_uuid=identity['site_uuid'], environment='fixture-copy', operation_id='initial',
                    output_dir=str(tmp_path/'private'), identity_confirmed=True)
    assert p.describe(**identity)['project'] == first['project']
    with pytest.raises(ControlError, match='mapping_not_found'):
        p.describe(identity['site_uuid'], 'fixture-copy')


def test_ancestor_symlink_rejected(operator, tmp_path):
    p, identity, _call = operator
    alias=tmp_path/'alias'; alias.symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(OSError):
        p.provision(**identity, operation_id='initial', output_dir=str(alias/'nested'), identity_confirmed=True)
    assert not (tmp_path/'nested').exists()


def test_concurrent_rotation_same_operation_one_active_key(operator, tmp_path):
    p, identity, call = operator
    first = call(identity_confirmed=True)
    request = dict(**identity, operation_id='rotation', rotate=True, identity_confirmed=True,
                   expected_credential=first['credential_hash'], output_dir=str(tmp_path/'rotated'))
    frappe.destroy()
    results = run_concurrent([lambda: p.provision(**request) for _ in range(3)])
    connect()
    assert all(status == 'ok' for status, _ in results)
    assert len({result['credential_hash'] for _, result in results}) == 1
    assert sum(result['output_state'] == 'created' for _, result in results) == 1
    assert frappe.db.count('Backend Credential', {'project':first['project'], 'status':'active'}) == 1
