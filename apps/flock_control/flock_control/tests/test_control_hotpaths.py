from datetime import UTC, datetime, timedelta
import io
import json
import os
from pathlib import Path
import time

import frappe
import pytest

from flock_control import api
from flock_control.authority import lobby
from flock_control.authority.operations import ControlError


def test_actor_utc_expiry_under_non_utc_timezone(monkeypatch):
    claims = dict(project='p1', room='r1', session='s1', subject='u1', endpoint='e1', role='host')
    state = dict(roles={'u1': 'host'}, entries={}, meeting_type='open', approved=[], denied=[])
    load_calls = []

    def fake_load(project, room):
        load_calls.append((project, room))
        return state

    monkeypatch.setattr(lobby, 'load', fake_load)
    monkeypatch.setattr(lobby, 'status', lambda c, s: 'admitted')

    prev_tz = os.environ.get('TZ')
    try:
        os.environ['TZ'] = 'Asia/Kolkata'
        time.tzset()

        future = datetime.now(UTC).replace(tzinfo=None) + timedelta(seconds=60)
        past = datetime.now(UTC).replace(tzinfo=None) - timedelta(seconds=60)
        current_expires = {'value': future}

        def fake_get_value(doctype, name, field, as_dict=False):
            if doctype == 'Connection Intent':
                return frappe._dict(grant='g1', status='active', expires_at=current_expires['value'])
            if doctype == 'Grant':
                return json.dumps(claims)
            raise AssertionError(f'unexpected lookup: {doctype}')

        monkeypatch.setattr(frappe.db, 'get_value', fake_get_value)

        got_claims, got_state = lobby.actor(dict(connection='c1'))
        assert got_claims['subject'] == 'u1'
        assert got_state is state
        assert len(load_calls) == 1

        current_expires['value'] = past
        with pytest.raises(ControlError) as exc:
            lobby.actor(dict(connection='c1'))
        assert exc.value.code == 'authority_expired'
    finally:
        if prev_tz is None:
            os.environ.pop('TZ', None)
        else:
            os.environ['TZ'] = prev_tz
        time.tzset()


def test_bind_and_finish_waiters_skip_unchanged_saves(monkeypatch):
    state = dict(roles={}, entries={}, meeting_type='open', approved=[], denied=[])
    saves = []
    monkeypatch.setattr(lobby, 'load', lambda project, room: state)
    monkeypatch.setattr(lobby, 'save', lambda project, room, s: saves.append(json.dumps(s, sort_keys=True)))

    assert lobby.bind('p1', 'r1', 'host1', dict(role='host', meeting_type='open')) == 'host'
    assert len(saves) == 1

    assert lobby.bind('p1', 'r1', 'host1', dict(role='host', meeting_type='open')) == 'host'
    assert len(saves) == 1

    assert lobby.bind('p1', 'r1', 'host1', dict(role='host', meeting_type='restricted')) == 'host'
    assert len(saves) == 2

    assert lobby.bind('p1', 'r1', 'm1', dict(role='member', approved=True)) == 'member'
    assert len(saves) == 3

    assert lobby.bind('p1', 'r1', 'm1', dict(role='member', approved=True)) == 'member'
    assert len(saves) == 3

    room_state = dict(
        entries={
            'k1': dict(subject='u1', session='s1', endpoint='e1', status='admitted', expires=time.time() + 60),
            'k2': dict(subject='u2', session='s1', endpoint='e2', status='waiting', expires=time.time() + 60),
        }
    )
    monkeypatch.setattr(
        frappe.db,
        'sql',
        lambda query, params=None, as_dict=False: [frappe._dict(admission=json.dumps(room_state))],
    )
    webhooks = []
    monkeypatch.setattr('flock_control.authority.webhooks.participant', lambda entry, event: webhooks.append((entry['subject'], event)))

    saves.clear()
    lobby.finish_waiters('p1', 'r1', subject='u1')
    assert saves == []
    assert webhooks == []

    lobby.finish_waiters('p1', 'r1', subject='u2')
    assert len(saves) == 1
    assert webhooks == [('u2', 'lobby_left')]
    assert json.loads(saves[0])['entries']['k2']['status'] == 'left'

    saves.clear()
    monkeypatch.setattr(
        frappe.db,
        'sql',
        lambda query, params=None, as_dict=False: [
            frappe._dict(admission=json.dumps(dict(entries={'k1': dict(status='admitted')})), has_waiting=1)
        ],
    )
    lobby.finish_waiters('p1', 'r1', expired=True)
    assert len(saves) == 1


def test_warm_worker_tolerates_db_failure(monkeypatch):
    monkeypatch.setenv('FLOCK_CONTROL_REUSE_SESSION', '1')
    monkeypatch.setattr(frappe.local, '_flock_session_ready', True, raising=False)
    calls = []

    def fail(reuse):
        calls.append(reuse)
        raise RuntimeError('db down')

    monkeypatch.setattr(api, '_ensure_frappe_session', fail)
    api.warm_worker()
    assert calls == [True]
    assert frappe.local._flock_session_ready is False


def test_fleet_secret_cache_and_rotation(tmp_path, monkeypatch):
    secret_file = tmp_path / 'fleet-secret'
    secret_file.write_text('secret-one\n')
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setitem(api._FLEET_SECRET_CACHE, 'key', None)
    monkeypatch.setitem(api._FLEET_SECRET_CACHE, 'value', None)

    reads = []
    orig_read_text = Path.read_text

    def counting_read_text(self, *args, **kwargs):
        if self == secret_file:
            reads.append(self)
        return orig_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, 'read_text', counting_read_text)

    assert api._fleet_secret() == 'secret-one'
    assert api._fleet_secret() == 'secret-one'
    assert len(reads) == 1

    st = os.stat(secret_file)
    time.sleep(0.015)
    secret_file.write_text('secret-two\n')
    os.utime(secret_file, ns=(st.st_atime_ns, st.st_mtime_ns))

    def call_app(token):
        captured = {}

        def start_response(status, headers):
            captured['status'] = status

        environ = {
            'PATH_INFO': '/internal/v1/health',
            'REQUEST_METHOD': 'POST',
            'HTTP_AUTHORIZATION': f'Bearer {token}',
            'HTTP_X_FLOCK_PROTOCOL': '999',
            'CONTENT_LENGTH': '0',
            'wsgi.input': io.BytesIO(b''),
        }
        body = b''.join(api.application(environ, start_response))
        return captured['status'], json.loads(body)

    status, payload = call_app('secret-one')
    assert (status, payload['code']) == ('403 Forbidden', 'invalid_fleet_credentials')
    assert len(reads) == 3

    status, payload = call_app('secret-two')
    assert status == '403 Forbidden'
    assert payload['code'] == 'unsupported_protocol'
    assert len(reads) == 3
    assert api._fleet_secret() == 'secret-two'
    assert len(reads) == 3

    status, payload = call_app('wrong-secret')
    assert status == '403 Forbidden'
    assert payload['code'] == 'invalid_fleet_credentials'

    rotated = tmp_path / 'fleet-secret.new'
    rotated.write_text('secret-three\n')
    os.replace(rotated, secret_file)
    status, payload = call_app('secret-two')
    assert (status, payload['code']) == ('403 Forbidden', 'invalid_fleet_credentials')
