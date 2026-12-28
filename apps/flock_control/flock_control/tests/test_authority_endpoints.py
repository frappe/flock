import json
import os
import uuid
from concurrent.futures import ThreadPoolExecutor

import frappe
import pytest
from flock_control.authority.operations import insert, ControlError, digest
from flock_control.authority import grants, enforcement, sessions

@pytest.fixture(autouse=True)
def database():
    frappe.init(site='control.localhost', sites_path=os.getcwd()); frappe.connect()
    yield
    frappe.db.rollback(); frappe.destroy()

def setup():
    project='endpoint-'+uuid.uuid4().hex
    insert('Project',project,status='active',resource_version=0)
    selected=sessions.ensure(project,dict(room='room',operation_id='ensure'))
    return project,selected

def issue(project, endpoint='first'):
    return grants.issue(project,dict(room='room',subject='alice',endpoint=endpoint))

def command(selected, **extra):
    return dict(kind='close_endpoint',room='room',session=selected['session'],subject='alice',endpoint='first',operation_id='close',**extra)

def test_closed_endpoint_fences_unused_issued_grants_and_never_reopens():
    p,s=setup(); old=issue(p); second=issue(p)
    result=enforcement.moderate(p,command(s))
    assert enforcement.moderate(p,command(s))==result
    enforcement.observe_closure(p,digest([p,'close']))
    assert frappe.db.get_value('Outbox',digest([p,'close']),'delivered_at')
    for grant in [old,second]:
        with pytest.raises(ControlError,match='endpoint_closed'):
            grants.consume(dict(token=grant['token'],project=p,room='room',protocol=1))
        with pytest.raises(ControlError,match='endpoint_closed'):
            sessions.inspect_grant(dict(token=grant['token'],project=p,room='room'))
    with pytest.raises(ControlError,match='endpoint_closed'): issue(p)
    assert issue(p,'new-activation')['session']==s['session']
    with pytest.raises(ControlError,match='operation_conflict'):
        enforcement.moderate(p,{**command(s),'endpoint':'new-activation'})

def test_remove_closes_all_existing_endpoints_without_banning_future_admission():
    p,s=setup(); first=issue(p); other=issue(p,'second')
    enforcement.moderate(p,dict(kind='remove_participant',room='room',session=s['session'],subject='alice',operation_id='remove'))
    assert json.loads(frappe.db.get_value('Room',digest([p,'room']),'banned_subjects') or '[]')==[]
    for grant in [first,other]:
        with pytest.raises(ControlError,match='endpoint_closed'):
            grants.admit(dict(token=grant['token'],project=p,room='room',protocol=1,generation='owner'))
    assert issue(p,'approved-again')

def test_closed_intended_connection_cannot_activate_or_renew():
    p,s=setup(); grant=issue(p)
    claims=grants.consume(dict(token=grant['token'],project=p,room='room',protocol=1))
    enforcement.lease(dict(project=p,session=s['session'],generation='owner',node_id='node',worker_id='worker'))
    enforcement.moderate(p,command(s))
    with pytest.raises(ControlError, match=r'authority_expired|endpoint_closed'):
        enforcement.activate(dict(project=p,connection=claims['connection'],generation='owner'))
    assert frappe.db.get_value('Connection Intent',claims['connection'],'status')=='revoked'

def test_release_alone_does_not_claim_native_stop_but_retirement_does():
    p,s=setup(); grant=issue(p)
    c=grants.consume(dict(token=grant['token'],project=p,room='room',protocol=1))
    enforcement.lease(dict(project=p,session=s['session'],generation='owner',node_id='node',worker_id='worker'))
    enforcement.activate(dict(project=p,connection=c['connection'],generation='owner'))
    grants.release(dict(project=p,connection=c['connection']))
    enforcement.moderate(p,command(s)); enforcement.observe_closure(p,digest([p,'close']))
    assert not frappe.db.get_value('Outbox',digest([p,'close']),'delivered_at')
    enforcement.retire(dict(project=p,session=s['session'],generation='owner'))
    enforcement.observe_closure(p,digest([p,'close']))
    assert frappe.db.get_value('Outbox',digest([p,'close']),'delivered_at')

def test_close_requires_current_explicit_session():
    p,s=setup(); issue(p)
    for body,code in [({k:v for k,v in command(s).items() if k!='session'},'session_required'),({**command(s),'session':'wrong'},'scope_mismatch')]:
        with pytest.raises(ControlError) as error: enforcement.moderate(p,body)
        assert error.value.code==code

def test_real_database_race_between_issue_and_endpoint_closure():
    p,s=setup(); issue(p); frappe.db.commit()
    def request(close):
        frappe.init(site='control.localhost',sites_path=os.getcwd()); frappe.connect()
        frappe.db.sql('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED')
        frappe.db.rollback()
        try:
            if close: result=enforcement.moderate(p,command(s))
            else: result=issue(p)
            frappe.db.commit(); return result
        except ControlError as error:
            frappe.db.rollback(); return error.code
        finally: frappe.destroy()
    with ThreadPoolExecutor(2) as pool: results=list(pool.map(request,[False,True]))
    frappe.db.rollback()
    assert results[1]['accepted']
    if isinstance(results[0],dict):
        with pytest.raises(ControlError,match='endpoint_closed'):
            grants.consume(dict(token=results[0]['token'],project=p,room='room',protocol=1))
    else: assert results[0]=='endpoint_closed'


def test_gateway_reconciliation_is_scoped_to_its_observed_sessions():
    p,s=setup(); first=issue(p)
    c=grants.consume(dict(token=first['token'],project=p,room='room',protocol=1))
    q, _t = setup(); second = issue(q)
    d=grants.consume(dict(token=second['token'],project=q,room='room',protocol=1))
    for connection in [c,d]:frappe.db.set_value('Connection Intent',connection['connection'],'expires_at','2000-01-01 00:00:00')
    enforcement.reconcile(dict(sessions=[dict(project=p,session=s['session'])]))
    assert frappe.db.get_value('Connection Intent',c['connection'],'status')=='expired'
    assert frappe.db.get_value('Connection Intent',d['connection'],'status')=='intended'
