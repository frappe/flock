"""Join-storm concurrency invariants (issue 53 guard).

These tests pass on the serialized project-lock implementation and must keep
passing after the lock is narrowed: grant single-use, idempotent operation
replay, synchronous receipts and ban/activation fencing under concurrent joins.
"""
import os
import threading
import uuid
import frappe
import pytest
from flock_control.authority.operations import insert, ControlError
from flock_control.authority.grants import issue, consume
from flock_control.authority.enforcement import lease, activate, moderate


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
def storm_room():
    connect()
    project = 'test-' + uuid.uuid4().hex
    insert('Project', project, status='active', resource_version=0)
    frappe.db.commit()
    frappe.destroy()
    return project, 'storm'


def test_concurrent_consume_keeps_grant_single_use_and_idempotency(storm_room):
    project, room = storm_room
    connect()
    issued = [issue(project, {'room': room, 'subject': 's%d' % i}) for i in range(8)]
    frappe.db.commit()
    frappe.destroy()
    op_ids = [uuid.uuid4().hex for _ in range(8)]

    def consume_at(i):
        token = issued[i]['token']
        return consume({'token': token, 'project': project, 'room': room,
                        'protocol': 1, 'operation_id': op_ids[i]})

    results = run_concurrent([(lambda i=i: consume_at(i)) for i in range(8)])
    assert all(r[0] == 'ok' for r in results), results
    connections = [r[1]['connection'] for r in results]
    assert len(set(connections)) == 8
    connect()
    try:
        assert frappe.db.count('Connection Intent', {'project': project}) == 8
        assert frappe.db.count('Operation', {'project': project}) == 8 + 8
        assert not frappe.db.count('Outbox', {'project': project})
    finally:
        frappe.destroy()
    connect()
    try:
        with pytest.raises(ControlError, match='grant_replayed'):
            consume({'token': issued[0]['token'], 'project': project,
                     'room': room, 'protocol': 1, 'operation_id': uuid.uuid4().hex})
        assert consume({'token': issued[1]['token'], 'project': project, 'room': room,
                        'protocol': 1, 'operation_id': op_ids[1]})['connection'] == connections[1]
        assert frappe.db.count('Connection Intent', {'project': project}) == 8
    finally:
        frappe.destroy()


def test_concurrent_same_grant_admits_exactly_once(storm_room):
    project, room = storm_room
    connect()
    token = issue(project, {'room': room, 'subject': 'race'})['token']
    frappe.db.commit()
    frappe.destroy()
    results = run_concurrent([
        lambda: consume({'token': token, 'project': project, 'room': room,
                         'protocol': 1, 'operation_id': uuid.uuid4().hex})
        for _ in range(2)])
    codes = sorted(r[1].code if r[0] == 'error' else 'admitted' for r in results)
    assert codes == ['admitted', 'grant_replayed'], results
    connect()
    try:
        assert frappe.db.count('Connection Intent', {'project': project}) == 1
    finally:
        frappe.destroy()


def test_concurrent_activate_then_ban_still_fences(storm_room):
    project, room = storm_room
    connect()
    issued = [issue(project, {'room': room, 'subject': 'a%d' % i}) for i in range(4)]
    claims = [consume({'token': g['token'], 'project': project, 'room': room, 'protocol': 1}) for g in issued]
    lease(dict(project=project, session=claims[0]['session'], generation='owner',
               node_id='node', worker_id='worker'))
    frappe.db.commit()
    frappe.destroy()
    results = run_concurrent([
        (lambda c=c: activate(dict(project=project, connection=c['connection'], generation='owner')))
        for c in claims])
    assert all(r[0] == 'ok' for r in results), results
    connect()
    try:
        assert frappe.db.count('Connection Intent', {'project': project, 'status': 'active'}) == 4
        moderate(project, dict(kind='ban_subject', room=room, subject='a0',
                               operation_id='ban-' + uuid.uuid4().hex))
        assert frappe.db.get_value('Connection Intent', claims[0]['connection'], 'status') == 'revoked'
        with pytest.raises(ControlError, match='subject_banned'):
            issue(project, {'room': room, 'subject': 'a0'})
        late = consume({'token': issue(project, {'room': room, 'subject': 'late'})['token'],
                        'project': project, 'room': room, 'protocol': 1})
        frappe.db.set_value('Connection Intent', late['connection'], 'status', 'revoked')
        with pytest.raises(ControlError, match='authority_expired'):
            activate(dict(project=project, connection=late['connection'], generation='owner'))
    finally:
        frappe.destroy()
