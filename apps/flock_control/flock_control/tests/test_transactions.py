import json
import os
import uuid
from pathlib import Path
import frappe
import pytest
from flock_control.authority.operations import execute, insert, digest, ControlError
from flock_control.authority.grants import issue, consume

@pytest.fixture(autouse=True)
def database():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    yield
    frappe.db.rollback()
    frappe.destroy()

def test_duplicate_conflict_version_and_outbox():
    pid = 'test-'+uuid.uuid4().hex
    insert('Project',pid,resource_version=0,status='active')
    def policy():
        frappe.db.set_value('Project',pid,'status','restricted')
        return {'accepted':True,'session':'test-session'}
    request = {'kind':'remove_participant'}
    assert execute(pid,'one',request,0,policy) == {'accepted':True,'session':'test-session'}
    assert execute(pid,'one',request,0,lambda: pytest.fail('reapplied')) == {'accepted':True,'session':'test-session'}
    assert frappe.db.count('Outbox',{'project':pid}) == 1
    with pytest.raises(ControlError,match='operation_conflict'):
        execute(pid,'one',{'kind':'issue_grant'},0,policy)
    with pytest.raises(ControlError,match='version_conflict'):
        execute(pid,'two',request,0,policy)
    frappe.db.commit()
    frappe.destroy()
    frappe.init(site='control.localhost',sites_path=os.getcwd()); frappe.connect()
    assert execute(pid,'one',request,0,lambda: pytest.fail('reapplied after restart')) == {'accepted':True,'session':'test-session'}

def test_grant_consumption_intent_and_rollback(monkeypatch):
    pid='test-'+uuid.uuid4().hex
    insert('Project',pid,resource_version=0,status='active')
    issued=issue(pid,{'room':'test','subject':'alice'})
    b=dict(token=issued['token'],project=pid,room='test',protocol=1)
    import flock_control.authority.grants as grants
    original=grants.insert
    def fail(kind,*args,**kw):
        if kind=='Connection Intent': raise RuntimeError('injected intent failure')
        return original(kind,*args,**kw)
    frappe.db.savepoint('before_consume')
    monkeypatch.setattr(grants,'insert',fail)
    with pytest.raises(RuntimeError): consume(b)
    frappe.db.rollback(save_point='before_consume')
    assert not frappe.db.get_value('Grant',{'project':pid},'consumed_at')
    assert not frappe.db.count('Connection Intent',{'project':pid})
    monkeypatch.setattr(grants,'insert',original)
    claims=consume(b)
    assert frappe.db.get_value('Connection Intent',claims['connection'],'grant') == claims['jti']
    assert frappe.db.get_value('Grant',claims['jti'],'consumed_at')
    with pytest.raises(ControlError,match='grant_replayed'): consume(b)
    assert not frappe.db.count('Outbox',{'project':pid})

def test_policy_and_outbox_rollback():
    pid='test-'+uuid.uuid4().hex
    insert('Project',pid,resource_version=0,status='active')
    frappe.db.savepoint('before_command')
    def fail():
        frappe.db.set_value('Project',pid,'status','restricted')
        raise RuntimeError('policy failure')
    with pytest.raises(RuntimeError): execute(pid,'op',{'kind':'remove_participant'},0,fail)
    frappe.db.rollback(save_point='before_command')
    assert frappe.db.get_value('Project',pid,'status') == 'active'
    assert not frappe.db.count('Operation',{'project':pid})
    assert not frappe.db.count('Outbox',{'project':pid})

def test_outbox_failure_rolls_back_policy_and_operation(monkeypatch):
    import flock_control.authority.operations as operations
    pid='test-'+uuid.uuid4().hex
    insert('Project',pid,resource_version=0,status='active')
    frappe.db.savepoint('before_outbox')
    original=operations.insert
    def failing_insert(kind,*args,**kwargs):
        if kind=='Outbox': raise RuntimeError('outbox unavailable')
        return original(kind,*args,**kwargs)
    monkeypatch.setattr(operations,'insert',failing_insert)
    def policy():
        frappe.db.set_value('Project',pid,'status','restricted')
        return {'accepted':True,'session':'test-session'}
    with pytest.raises(RuntimeError): execute(pid,'op',{'kind':'remove_participant'},0,policy)
    frappe.db.rollback(save_point='before_outbox')
    assert frappe.db.get_value('Project',pid,'status') == 'active'
    assert not frappe.db.count('Operation',{'project':pid})
    assert not frappe.db.count('Outbox',{'project':pid})

def test_consume_operation_replay():
    pid='test-'+uuid.uuid4().hex
    insert('Project',pid,resource_version=0,status='active')
    issued=issue(pid,{'room':'test','subject':'alice'})
    b=dict(token=issued['token'],project=pid,room='test',protocol=1,operation_id='consume-once')
    first=consume(b)
    assert consume(b) == first
    assert frappe.db.count('Connection Intent',{'project':pid}) == 1
    assert not frappe.db.count('Outbox',{'project':pid})
