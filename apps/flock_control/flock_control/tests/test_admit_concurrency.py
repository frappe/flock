"""Single-transaction join admission (batch 9 guard).

One `admit` control transaction replaces the consume+activate pair on the
join path: one Grant row lock, one ban-fencing Room lock, one intent insert,
one Operation receipt, one HTTP round trip. These tests prove the join
invariants survive the merge: grant single-use, idempotent operation replay,
absence of synchronous delivery work, ban fencing, live-assignment gating, and no metering or
quarantine writes on the join path.
"""
import os
import threading
import uuid
import frappe
import pytest
from flock_control.authority.operations import insert, ControlError, digest
from flock_control.authority.grants import issue, admit
from flock_control.authority.enforcement import lease, moderate


def connect():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    frappe.db.sql("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")


def run_concurrent(ops):
    barrier = threading.Barrier(len(ops))
    results = [None] * len(ops)

    def work(i):
        try:
            connect()
            barrier.wait(timeout=30)
            results[i] = ('ok', ops[i]())
            frappe.db.commit()
        except Exception as e:  # noqa: BLE001
            try:
                frappe.db.rollback()
            except Exception:  # noqa: BLE001
                pass
            results[i] = ('error', e)
        finally:
            frappe.destroy()

    threads = [threading.Thread(target=work, args=(i,)) for i in range(len(ops))]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    return results


@pytest.fixture()
def admit_room():
    connect()
    project = 'test-' + uuid.uuid4().hex
    insert('Project', project, status='active', resource_version=0)
    frappe.db.commit()
    frappe.destroy()
    return project, 'admit-room'


def session_of(project):
    connect()
    try:
        return frappe.db.get_value('Session', {'project': project}, 'name')
    finally:
        frappe.destroy()


def admit_call(token, project, room, generation, operation_id=None):
    return admit({'token': token, 'project': project, 'room': room,
                  'protocol': 1, 'generation': generation,
                  'operation_id': operation_id or uuid.uuid4().hex})


def test_concurrent_admits_keep_single_use_and_idempotency(admit_room):
    project, room = admit_room
    connect()
    issued = [issue(project, {'room': room, 'subject': 's%d' % i}) for i in range(8)]
    session = frappe.db.get_value('Session', {'project': project}, 'name')
    lease(dict(project=project, session=session, generation='owner',
               node_id='node', worker_id='worker'))
    frappe.db.commit()
    frappe.destroy()
    op_ids = [uuid.uuid4().hex for _ in range(8)]
    results = run_concurrent([
        (lambda i=i: admit_call(issued[i]['token'], project, room, 'owner', op_ids[i]))
        for i in range(8)])
    assert all(r[0] == 'ok' for r in results), results
    connections = [r[1]['connection'] for r in results]
    assert len(set(connections)) == 8
    connect()
    try:
        assert frappe.db.count('Connection Intent', {'project': project, 'status': 'active'}) == 8
        assert frappe.db.count('Operation', {'project': project}) == 16
        assert not frappe.db.count('Outbox', {'project': project})
        for op in op_ids:
            name = digest([project, op])
            assert frappe.db.exists('Operation', name)
        assert frappe.db.count('Usage Ledger Entry', {'project': project}) == 0
        assert frappe.db.count('Usage Quarantine Receipt', {'project': project}) == 0
    finally:
        frappe.destroy()
    connect()
    try:
        with pytest.raises(ControlError, match='grant_replayed'):
            admit_call(issued[0]['token'], project, room, 'owner')
        assert admit_call(issued[1]['token'], project, room, 'owner', op_ids[1])['connection'] == connections[1]
        assert frappe.db.count('Connection Intent', {'project': project}) == 8
        assert frappe.db.count('Operation', {'project': project}) == 16
    finally:
        frappe.destroy()


def test_concurrent_same_grant_admits_exactly_once(admit_room):
    project, room = admit_room
    connect()
    token = issue(project, {'room': room, 'subject': 'race'})['token']
    session = frappe.db.get_value('Session', {'project': project}, 'name')
    lease(dict(project=project, session=session, generation='owner',
               node_id='node', worker_id='worker'))
    frappe.db.commit()
    frappe.destroy()
    results = run_concurrent([
        lambda: admit_call(token, project, room, 'owner') for _ in range(2)])
    codes = sorted(r[1].code if r[0] == 'error' else 'admitted' for r in results)
    assert codes == ['admitted', 'grant_replayed'], results
    connect()
    try:
        assert frappe.db.count('Connection Intent', {'project': project}) == 1
    finally:
        frappe.destroy()


def test_admit_then_ban_still_fences(admit_room):
    project, room = admit_room
    connect()
    issued = [issue(project, {'room': room, 'subject': 'a%d' % i}) for i in range(4)]
    session = frappe.db.get_value('Session', {'project': project}, 'name')
    lease(dict(project=project, session=session, generation='owner',
               node_id='node', worker_id='worker'))
    frappe.db.commit()
    frappe.destroy()
    results = run_concurrent([
        (lambda g=g: admit_call(g['token'], project, room, 'owner')) for g in issued])
    assert all(r[0] == 'ok' for r in results), results
    connect()
    try:
        assert frappe.db.count('Connection Intent', {'project': project, 'status': 'active'}) == 4
        moderate(project, dict(kind='ban_subject', room=room, subject='a0',
                               operation_id='ban-' + uuid.uuid4().hex))
        assert frappe.db.get_value('Connection Intent', results[0][1]['connection'], 'status') == 'revoked'
        with pytest.raises(ControlError, match='subject_banned'):
            admit_call(issue(project, {'room': room, 'subject': 'a0'})['token'],
                       project, room, 'owner')
    finally:
        frappe.destroy()


def test_concurrent_admit_vs_ban_linearizes(admit_room):
    project, room = admit_room
    connect()
    issued = [issue(project, {'room': room, 'subject': 'racer'}) for _ in range(6)]
    session = frappe.db.get_value('Session', {'project': project}, 'name')
    lease(dict(project=project, session=session, generation='owner',
               node_id='node', worker_id='worker'))
    frappe.db.commit()
    frappe.destroy()
    ops = [(lambda g=g: admit_call(g['token'], project, room, 'owner')) for g in issued]
    ops.append(lambda: moderate(project, dict(kind='ban_subject', room=room,
                                              subject='racer', operation_id='race-ban')))
    results = run_concurrent(ops)
    assert results[-1][0] == 'ok', results[-1]
    for r in results[:-1]:
        assert r[0] == 'ok' or (r[0] == 'error' and r[1].code == 'subject_banned'), r
    connect()
    try:
        rows = frappe.db.get_all('Connection Intent',
                                 filters={'project': project, 'subject': 'racer'},
                                 fields=['name', 'status'])
        assert all(r.status != 'active' for r in rows), rows
    finally:
        frappe.destroy()


def test_admit_requires_live_assignment(admit_room):
    project, room = admit_room
    connect()
    token = issue(project, {'room': room, 'subject': 'nogeneration'})['token']
    frappe.db.commit()
    try:
        with pytest.raises(ControlError, match='authority_expired'):
            admit_call(token, project, room, 'missing')
        lease(dict(project=project, session=json_session(token),
                   generation='stale', node_id='node', worker_id='worker'))
        frappe.db.commit()
    finally:
        frappe.destroy()
    connect()
    try:
        frappe.db.set_value('Execution Assignment', digest([project, json_session(token), 'stale']),
                            'lease_expires_at', '2000-01-01 00:00:00')
        frappe.db.commit()
        with pytest.raises(ControlError, match='authority_expired'):
            admit_call(token, project, room, 'stale')
    finally:
        frappe.destroy()


def json_session(token):
    import hashlib
    import json
    claims = frappe.db.get_value('Grant',
        {'token_hash': hashlib.sha256(token.encode()).hexdigest()}, 'claims')
    return json.loads(claims)['session']
