import time
import uuid
import json
import os
import frappe
import pytest
from flock_control.authority.operations import insert, ControlError, digest
from flock_control.authority.grants import issue, consume
from flock_control.authority.enforcement import moderate, pending, receipt, reconcile, lease, activate

@pytest.fixture(autouse=True)
def database():
    frappe.init(site='control.localhost',sites_path=os.getcwd()); frappe.connect()
    yield
    frappe.db.rollback(); frappe.destroy()

def setup():
    project='test-'+uuid.uuid4().hex
    insert('Project',project,status='active',resource_version=0)
    grant=issue(project,dict(room='room',subject='alice'))
    body=dict(token=grant['token'],project=project,room='room',protocol=1)
    claims=consume(body)
    lease(dict(project=project,session=claims['session'],generation='owner',node_id='node',worker_id='worker'))
    activate(dict(project=project,connection=claims['connection'],generation='owner'))
    return project,claims

def test_ban_join_renewal_replay_and_delivery():
    p,c=setup()
    fresh=issue(p,dict(room='room',subject='alice'))
    command=dict(kind='ban_subject',room='room',subject='alice',operation_id='ban')
    accepted=moderate(p,command)
    assert moderate(p,command)==accepted
    with pytest.raises(ControlError,match='operation_conflict'): moderate(p,{**command,'subject':'bob'})
    with pytest.raises(ControlError,match='subject_banned'): issue(p,dict(room='room',subject='alice'))
    for renewal in [None,c['connection']]:
        with pytest.raises(ControlError,match='subject_banned'):
            consume(dict(token=fresh['token'],project=p,room='room',protocol=1,renew_connection=renewal))
    rows=[r for r in pending(dict(sessions=[dict(project=p,room='room',session=c['session'])])) if r['payload']['project']==p]
    assert rows==[r for r in pending(dict(sessions=[dict(project=p,room='room',session=c['session'])])) if r['payload']['project']==p] # crash before ACK redelivers
    with pytest.raises(ControlError,match='project/room'): receipt(dict(id=rows[0]['id'],project=p,generation='other'))
    receipt(dict(id=rows[0]['id'],project=p,generation='owner')); receipt(dict(id=rows[0]['id'],project=p,generation='owner'))
    assert frappe.db.get_value('Outbox',rows[0]['id'],'enforcement_receipt')
    assert not [r for r in pending(dict(sessions=[dict(project=p,room='room',session=c['session'])])) if r['payload']['project']==p]

def test_end_and_remove():
    p,c=setup()
    moderate(p,dict(kind='remove_participant',room='room',subject='alice',operation_id='remove'))
    assert frappe.db.get_value('Connection Intent',c['connection'],'status')=='revoked'
    assert issue(p,dict(room='room',subject='alice',endpoint='new')) # remove is not ban
    moderate(p,dict(kind='end_room',room='room',operation_id='end'))
    with pytest.raises(ControlError,match='room_ended'): issue(p,dict(room='room',subject='bob'))

def test_late_renewal_reconcile_and_owner_exclusion():
    p,c=setup()
    fresh=issue(p,dict(room='room',subject='alice'))
    frappe.db.set_value('Connection Intent',c['connection'],'expires_at','2000-01-01 00:00:00')
    with pytest.raises(ControlError,match='authority_expired'):
        consume(dict(token=fresh['token'],project=p,room='room',protocol=1,renew_connection=c['connection']))
    reconcile({})
    assert frappe.db.get_value('Connection Intent',c['connection'],'status')=='expired'
    with pytest.raises(ControlError,match='replacement_unavailable'):
        lease(dict(project=p,session=c['session'],generation='replacement',node_id='node',worker_id='worker'))
    frappe.db.set_value('Execution Assignment',digest([p,c['session'],'owner']),'lease_expires_at','2000-01-01 00:00:00')
    with pytest.raises(ControlError,match='lease_expired'):
        lease(dict(project=p,session=c['session'],generation='owner',node_id='node',worker_id='worker'))

def test_expired_owner_takeover_waits_for_clock_skew_margin(monkeypatch):
    from flock_control.authority import enforcement
    from datetime import datetime
    p,c=setup()
    expiry=time.time()+10
    identity=digest([p,c['session'],'owner'])
    frappe.db.set_value('Execution Assignment',identity,'lease_expires_at',datetime.fromtimestamp(expiry))
    request=dict(project=p,session=c['session'],generation='replacement',node_id='node',worker_id='new-worker')
    monkeypatch.setattr(enforcement.time,'time',lambda: expiry+4.9)
    with pytest.raises(ControlError,match='replacement_unavailable'): lease(request)
    monkeypatch.setattr(enforcement.time,'time',lambda: expiry+5.1)
    assert lease(request)['generation']=='replacement'
    assert frappe.db.get_value('Execution Assignment',identity,'status')=='retired'
    with pytest.raises(ControlError,match='generation_retired'):
        lease({**request,'generation':'owner'})


@pytest.mark.parametrize('zone', ['America/Los_Angeles', 'Asia/Kolkata'])
def test_authority_deadlines_are_utc_on_non_utc_hosts(monkeypatch, zone):
    from datetime import datetime, timezone
    from flock_control.authority import enforcement, grants
    prior = os.environ.get('TZ')
    clock = [time.time()]
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls.fromtimestamp(clock[0], tz)
    try:
        monkeypatch.setenv('TZ', zone)
        time.tzset()
        monkeypatch.setattr(enforcement.time, 'time', lambda: clock[0])
        monkeypatch.setattr(enforcement, 'datetime', Clock)
        monkeypatch.setattr(grants, 'datetime', Clock)
        p,c=setup()  # Activation must accept the freshly stored UTC deadlines.
        owner=dict(project=p,session=c['session'],generation='owner',node_id='node',worker_id='worker')
        clock[0]+=30
        assert lease(owner)['expires_at']==clock[0]+60
        fresh=issue(p,dict(room='room',subject='alice',ttl=60))
        assert consume(dict(token=fresh['token'],project=p,room='room',protocol=1,
                            renew_connection=c['connection']))['connection']==c['connection']
        replacement={**owner,'generation':'replacement','worker_id':'new-worker'}
        clock[0]+=64.9
        with pytest.raises(ControlError,match='replacement_unavailable'): lease(replacement)
        clock[0]+=.2
        assert lease(replacement)['generation']=='replacement'
        with pytest.raises(ControlError,match='generation_retired'): lease(owner)
        renewal=issue(p,dict(room='room',subject='alice'))
        with pytest.raises(ControlError,match='authority_expired'):
            consume(dict(token=renewal['token'],project=p,room='room',protocol=1,renew_connection=c['connection']))
        short=issue(p,dict(room='room',subject='bob',ttl=1))
        clock[0]+=2
        with pytest.raises(ControlError,match='grant_expired'):
            consume(dict(token=short['token'],project=p,room='room',protocol=1))
    finally:
        if prior is None: os.environ.pop('TZ', None)
        else: os.environ['TZ']=prior
        time.tzset()

def test_moderation_waits_for_every_assignment_barrier():
    from flock_control.authority.enforcement import retire
    p,c=setup()
    # A retired execution may still need an explicit native enforcement receipt.
    retire(dict(project=p,session=c['session'],generation='owner'))
    fresh=issue(p,dict(room='room',subject='bob'))
    second=consume(dict(token=fresh['token'],project=p,room='room',protocol=1))
    lease(dict(project=p,session=c['session'],generation='next',node_id='node',worker_id='next-worker'))
    activate(dict(project=p,connection=second['connection'],generation='next'))
    moderate(p,dict(kind='end_room',room='room',operation_id='end'))
    row=next(r for r in pending(dict(sessions=[dict(project=p,room='room',session=c['session'])])) if r['payload']['project']==p)
    first=receipt(dict(id=row['id'],project=p,generation='owner'))
    assert first['delivered'] is False
    assert first['assignments']==['owner']
    assert first['enforcement_receipt'] is None
    assert any(r['id']==row['id'] for r in pending(dict(sessions=[dict(project=p,room='room',session=c['session'])])))
    assert receipt(dict(id=row['id'],project=p,generation='owner'))['delivered'] is False
    assert receipt(dict(id=row['id'],project=p,generation='next'))['delivered'] is True
    assert not any(r['id']==row['id'] for r in pending(dict(sessions=[dict(project=p,room='room',session=c['session'])])))

def test_concurrent_assignment_receipts_do_not_overwrite_another_barrier():
    from concurrent.futures import ThreadPoolExecutor
    from flock_control.authority.enforcement import retire
    p,c=setup()
    retire(dict(project=p,session=c['session'],generation='owner'))
    fresh=issue(p,dict(room='room',subject='bob'))
    second=consume(dict(token=fresh['token'],project=p,room='room',protocol=1))
    lease(dict(project=p,session=c['session'],generation='next',node_id='node',worker_id='next-worker'))
    activate(dict(project=p,connection=second['connection'],generation='next'))
    moderate(p,dict(kind='end_room',room='room',operation_id='end'))
    row=next(r for r in pending(dict(sessions=[dict(project=p,room='room',session=c['session'])])) if r['payload']['project']==p)
    frappe.db.commit()
    # Hold the real transaction seam until both receipt callers are waiting.
    # Receipts serialize on the Outbox row lock (no project-wide wait).
    frappe.db.sql('select name from `tabOutbox` where name=%s for update',row['id'])
    ids=[]
    def acknowledge(generation):
        frappe.init(site='control.localhost',sites_path=os.getcwd());frappe.connect()
        try:
            ids.append(frappe.db.sql('select connection_id()')[0][0])
            result=receipt(dict(id=row['id'],generation=generation,project=p))
            frappe.db.commit()
            return result
        finally:
            frappe.db.rollback();frappe.destroy()
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures=[pool.submit(acknowledge,g) for g in ('owner','next')]
            try:
                deadline=time.monotonic()+5
                while True:
                    processes=frappe.db.sql('show full processlist',as_dict=True)
                    waiting=[r for r in processes if r.Id in ids and r.Info and 'tabOutbox' in r.Info and 'for update' in r.Info.lower()]
                    if len(waiting)==2:break
                    if time.monotonic()>deadline:pytest.fail('receipt callers did not reach the held transaction')
                    time.sleep(.01)
            finally:
                frappe.db.commit()
            results=[f.result(timeout=5) for f in futures]
        assert sorted(r['delivered'] for r in results)==[False,True]
        assert not any(r['id']==row['id'] for r in pending(dict(sessions=[dict(project=p,room='room',session=c['session'])])))
    finally:
        frappe.db.rollback()
        # Retire only this synthetic command even when the regression is reproduced.
        for g in ('owner','next'):receipt(dict(id=row['id'],project=p,generation=g))
        frappe.db.commit()


def test_independent_shard_leases_exclude_competing_owners_only_on_the_same_shard():
    from flock_control.authority.enforcement import retire
    p='shards-'+uuid.uuid4().hex
    insert('Project',p,status='active',resource_version=0)
    g=issue(p,dict(room='room',subject='alice'))
    c=consume(dict(token=g['token'],project=p,room='room',protocol=1))
    first=dict(project=p,session=c['session'],generation='shard-a-owner',node_id='host',worker_id='worker-a',shard_id='a',execution_protocol=2,cohort_id='coordinator')
    second={**first,'generation':'shard-b-owner','worker_id':'worker-b','shard_id':'b'}
    assert lease(first)['shard_id']=='a'
    assert lease(second)['shard_id']=='b'
    with pytest.raises(ControlError,match='replacement_unavailable'):
        lease({**first,'generation':'competing'})
    with pytest.raises(ControlError) as wrong_shard:
        lease({**first,'shard_id':'b'})
    assert wrong_shard.value.code=='scope_mismatch'
    with pytest.raises(ControlError,match='replacement_unavailable'):
        lease(dict(project=p,session=c['session'],generation='legacy',node_id='host',worker_id='legacy'))
    activate(dict(project=p,connection=c['connection'],generation=first['generation']))
    retire(first)
    assert lease(second)['generation']==second['generation']
    assert lease({**first,'generation':'replacement'})['shard_id']=='a'
    with pytest.raises(ControlError,match='generation_retired'): lease(first)


def test_new_coordinator_cannot_bypass_takeover_by_choosing_an_unused_shard(monkeypatch):
    from flock_control.authority import enforcement
    from datetime import datetime, timezone
    p='cohort-'+uuid.uuid4().hex
    insert('Project',p,status='active',resource_version=0)
    g=issue(p,dict(room='room',subject='alice'))
    c=consume(dict(token=g['token'],project=p,room='room',protocol=1))
    old=dict(project=p,session=c['session'],generation='old-one',node_id='host',worker_id='worker-one',shard_id='1',execution_protocol=2,cohort_id='old-coordinator')
    lease(old)
    second={**old,'generation':'old-two','worker_id':'worker-two','shard_id':'2'}
    lease(second)
    new={**old,'generation':'new-zero','worker_id':'worker-zero','shard_id':'0','cohort_id':'new-coordinator'}
    with pytest.raises(ControlError,match='replacement_unavailable'):lease(new)
    now=time.time()
    for generation,expiry in [('old-one',now-10),('old-two',now+10)]:
        frappe.db.set_value('Execution Assignment',digest([p,c['session'],generation]),'lease_expires_at',datetime.fromtimestamp(expiry,timezone.utc).replace(tzinfo=None))
    monkeypatch.setattr(enforcement.time,'time',lambda:now+14.9)
    with pytest.raises(ControlError,match='replacement_unavailable'):lease(new)
    monkeypatch.setattr(enforcement.time,'time',lambda:now+15.1)
    assert lease(new)['generation']=='new-zero'
    with pytest.raises(ControlError,match='generation_retired'):lease(old)
