"""Changes made through one gateway reach the gateway that runs the Session."""
import uuid

import frappe
import pytest

from flock_control.authority import lobby
from flock_control.authority.enforcement import pending, receipt
from flock_control.authority.grants import issue
from flock_control.authority.operations import execute_fast
from flock_control.metering import retention

from .test_join_concurrency import connect


@pytest.fixture
def call(storm_room):
    connect()
    project, room = storm_room
    session = issue(project, dict(room=room, subject='member', role='member'))['session']
    yield project, room, session
    frappe.db.rollback()
    frappe.destroy()


def notices(call):
    project, room, session = call
    return pending(dict(sessions=[dict(project=project, room=room, session=session)]))


def set_role(call, role, operation_id=None):
    project, room, session = call
    operation_id = operation_id or uuid.uuid4().hex

    def apply():
        state = lobby.load(project, room)
        state['roles']['member'] = role
        lobby.save(project, room, state)
        lobby.notify(dict(project=project, room=room, session=session), 'role_changed', operation_id, 'member')
        return dict(subject='member', role=role)
    execute_fast(project, operation_id, dict(kind='set_role', payload=role), apply)


def test_a_late_notice_carries_the_current_role(call):
    set_role(call, 'cohost')
    set_role(call, 'member')
    assert [row['payload']['role'] for row in notices(call)] == ['member', 'member']


def test_a_repeated_operation_stays_silent_even_after_its_notice_is_deleted(call):
    set_role(call, 'cohost', 'same')
    set_role(call, 'cohost', 'same')
    [row] = notices(call)
    assert retention.expire_outbox(call[0], 'role_changed', limit=10) == 0
    assert receipt(dict(id=row['id'], project=call[0], generation='g1'))['delivered']
    assert retention._expire_outbox('role_changed', 10, None, project=call[0], delivered=True)[0] == 1
    set_role(call, 'cohost', 'same')
    assert notices(call) == []


def test_notices_nobody_can_receive_do_not_hide_a_running_call(call):
    project, room, session = call
    waiting = dict(project=project, room='waiting', session='waiting-session')
    for index in range(101):
        execute_fast(project, f'waiting-{index}', dict(kind='lobby_decision', payload=index),
            lambda index=index: lobby.notify(waiting, 'lobby_changed', f'waiting-{index}') or {})
    set_role(call, 'cohost')
    rows = pending(dict(sessions=[dict(project=project, room=room, session=session, running=True), waiting]))
    assert len(rows) == 100
    assert rows[0]['payload']['reason'] == 'role_changed'
