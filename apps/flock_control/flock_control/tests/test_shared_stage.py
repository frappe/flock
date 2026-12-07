import os
import uuid
import frappe
import pytest
from flock_control.authority.operations import insert, digest, ControlError
from flock_control.authority.grants import issue, consume
from flock_control.authority.enforcement import moderate, lease, activate, pending

@pytest.fixture(autouse=True)
def database():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    yield
    frappe.db.rollback()
    frappe.destroy()

def setup():
    project = 'test-' + uuid.uuid4().hex
    insert('Project', project, status='active', resource_version=0)
    grant = issue(project, dict(room='room', subject='alice'))
    claims = consume(dict(token=grant['token'], project=project, room='room', protocol=1))
    lease(dict(project=project, session=claims['session'], generation='owner', node_id='node', worker_id='worker'))
    activate(dict(project=project, connection=claims['connection'], generation='owner'))
    return project, claims

def test_spotlight_is_typed_idempotent_and_audited():
    project, claims = setup()
    op = dict(kind='spotlight', room='room', subject='alice', operation_id='spot-' + uuid.uuid4().hex)
    first = moderate(project, op)
    assert first['accepted'] is True
    assert moderate(project, op) == first
    with pytest.raises(ControlError, match='operation_conflict'):
        moderate(project, dict(op, subject='bob'))
    assert frappe.db.get_value('Operation', digest([project, op['operation_id']]), 'status') == 'accepted'
    rows = [r for r in pending({'sessions':[dict(project=project,room='room',session=claims['session'])]}) if r['payload'].get('subject') == 'alice' and r['payload'].get('reason') == 'spotlight']
    assert len(rows) == 1, 'spotlight waits for gateway delivery like other moderation'

def test_spotlight_rejects_unknown_room_and_subject():
    project, _ = setup()
    with pytest.raises(ControlError, match='not_found'):
        moderate(project, dict(kind='spotlight', room='nope', subject='alice', operation_id='x1'))
    with pytest.raises(ControlError, match='not_found'):
        moderate(project, dict(kind='spotlight', room='room', subject='ghost', operation_id='x2'))
