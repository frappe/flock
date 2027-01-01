from datetime import UTC, datetime, timedelta
import io
import json
import os
from pathlib import Path
import time
from types import SimpleNamespace
import frappe
import pytest
from flock_control import api
from flock_control.authority import enforcement, limits, lobby, sessions, webhooks
from flock_control.authority.operations import ControlError


def test_actor_utc_expiry_under_non_utc_timezone(monkeypatch):
    claims = dict(project='p1', room='r1', session='s1', subject='u1', endpoint='e1', role='host')
    state = dict(roles={'u1': 'host'}, entries={}, meeting_type='open', approved=[], denied=[])
    load_calls = []
    monkeypatch.setattr(lobby, 'load', lambda p, r: (load_calls.append((p, r)), state)[1])
    monkeypatch.setattr(lobby, 'status', lambda c, s: 'admitted')
    prev_tz = os.environ.get('TZ')
    try:
        os.environ['TZ'] = 'Asia/Kolkata'; time.tzset()
        now = datetime.now(UTC).replace(tzinfo=None)
        exp = [now + timedelta(seconds=60)]
        def fake_get_value(doctype, name, field, as_dict=False):
            if doctype == 'Connection Intent': return frappe._dict(grant='g1', status='active', expires_at=exp[0])
            if doctype == 'Grant': return json.dumps(claims)
            raise AssertionError(f'unexpected lookup: {doctype}')
        monkeypatch.setattr(frappe.local, 'db', SimpleNamespace(get_value=fake_get_value), raising=False)
        got_claims, got_state = lobby.actor(dict(connection='c1'))
        assert got_claims['subject'] == 'u1' and got_state is state and len(load_calls) == 1
        exp[0] = now - timedelta(seconds=60)
        with pytest.raises(ControlError) as exc: lobby.actor(dict(connection='c1'))
        assert exc.value.code == 'authority_expired'
    finally:
        if prev_tz is None: os.environ.pop('TZ', None)
        else: os.environ['TZ'] = prev_tz
        time.tzset()


def test_bind_and_finish_waiters_skip_unchanged_saves(monkeypatch):
    state = dict(roles={}, entries={}, meeting_type='open', approved=[], denied=[])
    saves, hook_calls = [], []
    monkeypatch.setattr(lobby, 'load', lambda p, r: state)
    monkeypatch.setattr(lobby, 'save', lambda p, r, s: saves.append(json.dumps(s, sort_keys=True)))
    for subject, payload, role, count in [
        ('host1', dict(role='host', meeting_type='open'), 'host', 1),
        ('host1', dict(role='host', meeting_type='open'), 'host', 1),
        ('host1', dict(role='host', meeting_type='restricted'), 'host', 2),
        ('m1', dict(role='member', approved=True), 'member', 3),
        ('m1', dict(role='member', approved=True), 'member', 3),
    ]:
        assert lobby.bind('p1', 'r1', subject, payload) == role and len(saves) == count
    room_state = dict(entries={
        'k1': dict(subject='u1', session='s1', endpoint='e1', status='admitted', expires=time.time() + 60),
        'k2': dict(subject='u2', session='s1', endpoint='e2', status='waiting', expires=time.time() + 60),
    })
    monkeypatch.setattr(frappe.local, 'db', SimpleNamespace(sql=lambda q, p=None, as_dict=False: [frappe._dict(admission=json.dumps(room_state))]), raising=False)
    monkeypatch.setattr('flock_control.authority.webhooks.participant', lambda e, ev: hook_calls.append((e['subject'], ev)))
    saves.clear(); lobby.finish_waiters('p1', 'r1', subject='u1')
    assert saves == [] and hook_calls == []
    lobby.finish_waiters('p1', 'r1', subject='u2')
    assert len(saves) == 1 and hook_calls == [('u2', 'lobby_left')] and json.loads(saves[0])['entries']['k2']['status'] == 'left'
    saves.clear()
    stale = frappe._dict(admission=json.dumps(dict(entries={'k1': dict(status='admitted')})), has_waiting=1)
    monkeypatch.setattr(frappe.local, 'db', SimpleNamespace(sql=lambda q, p=None, as_dict=False: [stale]), raising=False)
    lobby.finish_waiters('p1', 'r1', expired=True)
    assert len(saves) == 1


def test_claim_housekeeping_room_lock_order_and_cursors(monkeypatch):
    waiting = [frappe._dict(room_name=f'r{i}', project='p1', room_id=f'room-{i}') for i in (2, 3, 4)]
    ending = [frappe._dict(room_name=f'r{i}', project='p1', room_id=f'room-{i}') for i in (1, 3)]
    idle = [frappe._dict(room_name=f'r{i}', project='p1', room_id=f'room-{i}') for i in (2, 4)]
    def fake_sql(q, params=None, as_dict=False):
        if 'r.has_waiting=1' in q: return [r for r in waiting if r.room_name > params[0]][:params[1]]
        if "s.status='ending'" in q: return [r for r in ending if r.room_name > params[0]][:params[1]]
        if "s.status='active'" in q: return [r for r in idle if r.room_name > params[-2]][:params[-1]]
        return []
    monkeypatch.setattr(frappe.local, 'db', SimpleNamespace(sql=fake_sql), raising=False)
    for attr, val in [('WAITING_SWEEP_LIMIT', 2), ('ENDING_SWEEP_LIMIT', 1), ('IDLE_SWEEP_LIMIT', 1), ('_waiting_cursor', ''), ('_ending_cursor', ''), ('_idle_cursor', '')]:
        monkeypatch.setattr(webhooks, attr, val)
    monkeypatch.setattr(limits, 'sweep_budget_alerts', lambda: None)
    events, rec = [], [('r1', 'i1', frappe._dict(project='p1', name='i1'), dict(room='room-1')), ('r4', 'i4', frappe._dict(project='p1', name='i4'), dict(room='room-4'))]
    monkeypatch.setattr(enforcement, 'reconcile_candidates', lambda b: (datetime.now(UTC).replace(tzinfo=None), rec))
    monkeypatch.setattr(enforcement, 'apply_reconcile_item', lambda item, claims, now: events.append(('reconcile', claims['room'])))
    monkeypatch.setattr(sessions, 'room_lock', lambda p, r: events.append(('lock', r)))
    monkeypatch.setattr(lobby, 'finish_waiters', lambda p, r, expired=False: events.append(('waiters', r)))
    monkeypatch.setattr(sessions, 'current', lambda p, r: events.append(('ending', r)))
    monkeypatch.setattr(sessions, 'sweep_idle', lambda p, r: events.append(('idle', r)))
    webhooks.claim({})
    assert events == [('reconcile', 'room-1'), ('lock', 'room-1'), ('ending', 'room-1'), ('lock', 'room-2'), ('waiters', 'room-2'), ('lock', 'room-2'), ('idle', 'room-2'), ('lock', 'room-3'), ('waiters', 'room-3'), ('reconcile', 'room-4')]
    assert (webhooks._waiting_cursor, webhooks._ending_cursor, webhooks._idle_cursor) == ('r3', 'r1', 'r2')
    events.clear(); rec.clear(); webhooks.claim({})
    assert events == [('lock', 'room-3'), ('ending', 'room-3'), ('lock', 'room-4'), ('waiters', 'room-4'), ('lock', 'room-4'), ('idle', 'room-4')]
    assert (webhooks._waiting_cursor, webhooks._ending_cursor, webhooks._idle_cursor) == ('', 'r3', 'r4')
    events.clear(); webhooks.claim({})
    assert events == [('lock', 'room-1'), ('ending', 'room-1'), ('lock', 'room-2'), ('waiters', 'room-2'), ('lock', 'room-2'), ('idle', 'room-2'), ('lock', 'room-3'), ('waiters', 'room-3')]
    assert (webhooks._waiting_cursor, webhooks._ending_cursor, webhooks._idle_cursor) == ('r3', 'r1', 'r2')


def test_warm_worker_tolerates_db_failure(monkeypatch):
    monkeypatch.setenv('FLOCK_CONTROL_REUSE_SESSION', '1')
    monkeypatch.setattr(frappe.local, '_flock_session_ready', True, raising=False)
    calls = []
    monkeypatch.setattr(api, '_ensure_frappe_session', lambda reuse: (calls.append(reuse), (_ for _ in ()).throw(RuntimeError('db down'))))
    api.warm_worker()
    assert calls == [True] and frappe.local._flock_session_ready is False


def test_fleet_secret_cache_and_rotation(tmp_path, monkeypatch):
    s1, s2, s3 = 'secret-one-' + '1' * 24, 'secret-two-' + '2' * 24, 'secret-three-' + '3' * 24
    secret_file = tmp_path / 'fleet-secret'; secret_file.write_text(s1 + '\n')
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))
    monkeypatch.setitem(api._FLEET_SECRET_CACHE, 'key', None); monkeypatch.setitem(api._FLEET_SECRET_CACHE, 'value', None)
    reads, orig = [], Path.read_text
    monkeypatch.setattr(Path, 'read_text', lambda self, *a, **kw: (reads.append(self) if self == secret_file else None, orig(self, *a, **kw))[1])
    assert api._fleet_secret() == s1 and api._fleet_secret() == s1 and len(reads) == 1
    st = os.stat(secret_file); time.sleep(0.015); secret_file.write_text(s2 + '\n'); os.utime(secret_file, ns=(st.st_atime_ns, st.st_mtime_ns))
    def req(token):
        cap = {}
        env = {'PATH_INFO': '/internal/v1/health', 'REQUEST_METHOD': 'POST', 'HTTP_AUTHORIZATION': f'Bearer {token}', 'HTTP_X_FLOCK_PROTOCOL': '999', 'CONTENT_LENGTH': '0', 'wsgi.input': io.BytesIO(b'')}
        body = b''.join(api.application(env, lambda s, h: cap.setdefault('s', s)))
        return cap['s'], json.loads(body)['code']
    assert req(s1) == ('403 Forbidden', 'invalid_fleet_credentials') and len(reads) == 3
    assert req(s2) == ('403 Forbidden', 'unsupported_protocol') and len(reads) == 3
    assert api._fleet_secret() == s2 and len(reads) == 3
    assert req('wrong-secret') == ('403 Forbidden', 'invalid_fleet_credentials')
    rotated = tmp_path / 'fleet-secret.new'; rotated.write_text(s3 + '\n'); os.replace(rotated, secret_file)
    assert req(s2) == ('403 Forbidden', 'invalid_fleet_credentials')
