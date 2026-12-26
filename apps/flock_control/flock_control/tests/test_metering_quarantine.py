import json
import os
from datetime import datetime, timedelta
import frappe
import pytest
from flock_control.tests.test_metering_ledger import sample
from flock_control.metering import ledger
from flock_control.authority.operations import ControlError, digest

@pytest.fixture(autouse=True)
def database():
    frappe.init(site='control.localhost', sites_path=os.getcwd()); frappe.connect()
    yield
    frappe.db.rollback(); frappe.destroy()

def invalid():
    b=sample(); b['window_start']=str(datetime.now().replace(microsecond=0)+timedelta(seconds=1))
    return b

def test_quarantine_is_zero_charge_and_exact_retry_advances_delivery():
    from flock_control.metering.quarantine import quarantine
    b=invalid(); raw=json.dumps(b,indent=2)
    with pytest.raises(ControlError,match='ambiguous_window'): ledger.accept(b)
    request=dict(checkpoint=raw,reason='Historic reversed clock; no provable usage')
    result=quarantine(request,'test-operator')
    assert result['quantity']=='0' and result['disposition']=='quarantined'
    assert quarantine(request,'test-operator')==result
    assert ledger.accept(b)==result
    with pytest.raises(ControlError): ledger.accept({**b,'cumulative':'101'})
    view=ledger.revision(dict(project=b['project'],period=b['window_end'][:7],operation_id='review'))
    assert view['quantity']=='0' and view['connected_milliseconds']=='0'
    assert view['quarantine_receipts'][0]['receipt']==result['receipt']

def test_operator_endpoint_refuses_fleet_and_records_authenticated_identity(tmp_path,monkeypatch):
    import io
    import hashlib
    from flock_control.api import application
    token='jbop_test-only-operator-credential'
    (tmp_path/'fleet-secret').write_text('test-only-fleet-' + '0' * 20)
    (tmp_path/'metering-operators.json').write_text(json.dumps({'reviewer':hashlib.sha256(token.encode()).hexdigest()}))
    monkeypatch.setenv('FLOCK_DATA_DIR',str(tmp_path))
    b=invalid(); frappe.db.commit()
    payload=json.dumps(dict(checkpoint=json.dumps(b),reason='Confirmed invalid window')).encode()
    def request(credential):
        status=[]
        result=application(dict(HTTP_AUTHORIZATION='Bearer '+credential,HTTP_X_FLOCK_PROTOCOL='1',REQUEST_METHOD='POST',PATH_INFO='/operator/v1/usage-quarantine',CONTENT_LENGTH=str(len(payload)),**{'wsgi.input':io.BytesIO(payload)}),lambda value,headers:status.append(value))
        frappe.init(site='control.localhost',sites_path=os.getcwd());frappe.connect()
        return status[0],json.loads(b''.join(result))
    for credential in ['test-only-fleet','backend','participant','']:
        assert request(credential)[0]=='403 Forbidden'
    status,result=request(token)
    assert status=='200 OK' and result['disposition']=='quarantined'
    doc=frappe.get_doc('Usage Quarantine Receipt',result['receipt'])
    assert doc.operator_identity=='reviewer' and doc.operator_reason=='Confirmed invalid window'

def test_receipt_preserves_bytes_digest_identity_and_is_append_only():
    import hashlib
    from flock_control.metering.quarantine import quarantine
    b=invalid();raw=json.dumps(b,indent=3)
    result=quarantine(dict(checkpoint=raw,reason='No provable interval'),'operator')
    doc=frappe.get_doc('Usage Quarantine Receipt',result['receipt'])
    assert doc.payload==raw and doc.payload_digest==hashlib.sha256(raw.encode()).hexdigest()
    assert json.loads(doc.payload)==b and doc.rejection_reason=='ambiguous_window'
    doc.operator_reason='changed'
    with pytest.raises(frappe.ValidationError,match='append-only'):doc.save(ignore_permissions=True)
    with pytest.raises(frappe.ValidationError,match='append-only'):doc.delete(ignore_permissions=True)
    with pytest.raises(ControlError,match='quarantine_conflict'):
        quarantine(dict(checkpoint=json.dumps(b),reason='No provable interval'),'operator')
    with pytest.raises(ControlError):
        quarantine(dict(checkpoint=json.dumps({**b,'cumulative':'1000'}),reason='No provable interval'),'operator')

def test_rollback_cannot_allow_delivery_and_quarantine_is_visible_after_sealing():
    from flock_control.metering.quarantine import quarantine
    b=invalid();request=dict(checkpoint=json.dumps(b),reason='Window invalid')
    period=b['window_end'][:7]
    sealed=ledger.revision(dict(project=b['project'],period=period,operation_id='seal-before'),seal=True)
    frappe.db.savepoint('receipt_crash')
    receipt=quarantine(request,'operator')
    frappe.db.rollback(save_point='receipt_crash')
    with pytest.raises(ControlError,match='ambiguous_window'):ledger.accept(b)
    assert not frappe.db.exists('Usage Quarantine Receipt',receipt['receipt'])
    receipt=quarantine(request,'operator')
    later=ledger.revision(dict(project=b['project'],period=period,operation_id='seal-after'),seal=True)
    assert later['quantity']==sealed['quantity']=='0'
    assert later['revision']==sealed['revision']
    assert later['quarantine_appendix']['receipts'][0]['receipt']==receipt['receipt']
    session=frappe.db.get_value('Connection Intent',b['connection'],'session')
    assert ledger.evidence(dict(project=b['project'],session=session))['quarantine_receipts']==later['quarantine_appendix']['receipts']
    with pytest.raises(ControlError):ledger.accept({**b,'cumulative':'101'})

def test_quarantined_cumulative_is_never_reconstructed_as_later_usage():
    from flock_control.metering.quarantine import quarantine
    b=invalid(); b['cumulative']='999'
    quarantine(dict(checkpoint=json.dumps(b),reason='Unprovable window'),'operator')
    good={**b,'sequence':'2','cumulative':'1000','window_start':b['window_end']}
    assert ledger.accept(good)['quantity']=='1'

def test_full_spool_recovery_uses_real_committed_control_receipt(tmp_path,monkeypatch):
    import hashlib
    import subprocess
    import threading
    from wsgiref.simple_server import make_server
    from flock_control.api import application
    token='jbop_full-spool-test'
    (tmp_path/'fleet-secret').write_text('test-fleet-' + '0' * 24)
    (tmp_path/'metering-operators.json').write_text(json.dumps({'test-operator':hashlib.sha256(token.encode()).hexdigest()}))
    monkeypatch.setenv('FLOCK_DATA_DIR',str(tmp_path))
    b=invalid();frappe.db.commit()
    with make_server('127.0.0.1',0,application) as server:
        thread=threading.Thread(target=server.serve_forever);thread.start()
        try:
            root=__import__('pathlib').Path(__file__).resolve().parents[4]
            script='''
import {Spool} from './packages/server/src/metering/spool.ts';
import assert from 'node:assert/strict';
const b=JSON.parse(process.env.CHECKPOINT),url=process.env.TEST_CONTROL;
let spool=new Spool(process.env.TEST_SPOOL,1);spool.append(b);spool.close();
spool=new Spool(process.env.TEST_SPOOL,1);spool.recover();
const call=async(path,body,token)=>{const r=await fetch(url+path,{method:'POST',headers:{Authorization:'Bearer '+token,'X-Flock-Protocol':'1'},body:JSON.stringify(body)});const v=await r.json();if(!r.ok)throw Error(v.code);return v;};
const send=b=>call('/internal/v1/usage-checkpoint',b,'test-fleet-000000000000000000000000');
await assert.rejects(spool.flush(send),/ambiguous_window/);
const pending=[];await assert.rejects(spool.flush(async b=>{pending.push(b);return send(b);}),/ambiguous_window/);
const receipt=await call('/operator/v1/usage-quarantine',{checkpoint:JSON.stringify(pending[0]),reason:'Reviewed invalid historic window'},'jbop_full-spool-test');
assert.equal(receipt.quantity,'0');
await spool.flush(send); // Only committed control receipt permits this ACK.
await assert.rejects(spool.flush(send),/ambiguous_window/); // Restart tail retains exact invalid window.
spool.close();console.log('FULL_SPOOL_REAL_CONTROL committed receipt unblocked original; invalid tail retained');
'''
            result=subprocess.run(['node','--import','tsx','--input-type=module','-e',script],cwd=root,env={**os.environ,'CHECKPOINT':json.dumps(b),'TEST_CONTROL':f'http://127.0.0.1:{server.server_port}','TEST_SPOOL':str(tmp_path/'spool.sqlite')},text=True,capture_output=True,timeout=20)
            assert result.returncode==0,result.stdout+result.stderr
            print(result.stdout)
        finally:server.shutdown();thread.join()

@pytest.mark.parametrize('mutation',[{'reason':'different reason'},{'operator':'different operator'},{'cumulative':'101'}])
def test_changed_quarantine_request_conflicts(mutation):
    from flock_control.metering.quarantine import quarantine
    b=invalid();request=dict(checkpoint=json.dumps(b),reason='Original reason')
    original=quarantine(request,'operator')
    changed={**request,'reason':mutation.get('reason','Original reason')}
    if 'cumulative' in mutation:changed['checkpoint']=json.dumps({**b,'cumulative':mutation['cumulative']})
    with pytest.raises(ControlError):quarantine(changed,mutation.get('operator','operator'))
    assert quarantine(request,'operator')==original


def test_valid_checkpoint_cannot_be_quarantined():
    from flock_control.metering.quarantine import quarantine
    b=sample()
    with pytest.raises(ControlError,match='checkpoint_is_valid'):
        quarantine(dict(checkpoint=json.dumps(b),reason='Invalid request to waive valid usage'),'operator')
    assert ledger.accept(b)['quantity']=='100'

def test_later_quarantine_appendix_does_not_replace_hashed_seal_evidence():
    from flock_control.metering.quarantine import quarantine
    b=invalid()
    first=quarantine(dict(checkpoint=json.dumps(b),reason='First invalid window'),'operator')
    seal=ledger.revision(dict(project=b['project'],period=b['window_end'][:7],operation_id='sealed'),seal=True)
    later={**b,'sequence':'2','cumulative':'101'}
    second=quarantine(dict(checkpoint=json.dumps(later),reason='Second invalid window'),'operator')
    view=ledger.revision(dict(project=b['project'],period=b['window_end'][:7],operation_id='review-after'),seal=True)
    assert view['quarantine_receipts']==seal['quarantine_receipts']
    assert view['quarantine_appendix']['sealed_revision']==seal['revision']
    assert [r['receipt'] for r in view['quarantine_appendix']['receipts']]==[second['receipt']]
    snapshot={k:v for k,v in view.items() if k not in ('revision','quarantine_appendix')}
    assert digest(snapshot)==view['revision']
    assert snapshot['quarantine_receipts'][0]['receipt']==first['receipt']


def test_quarantine_review_exposes_exact_window_and_identity():
    import hashlib
    from flock_control.metering.quarantine import quarantine
    b=invalid();b['source_id']='µ-source'
    raw=json.dumps(b,ensure_ascii=False,indent=2).replace('\n','\r\n')+'\r\n'
    receipt=quarantine(dict(checkpoint=raw,reason='Reviewed exact original bytes'),'operator')
    session=frappe.db.get_value('Connection Intent',b['connection'],'session')
    row=ledger.evidence(dict(project=b['project'],session=session))['quarantine_receipts'][0]
    for key in ('window_start','window_end','source_id','boot_id','execution_generation','leg_type','sequence'):
        assert row[key]==b[key]
    assert row['quantity']=='0' and row['waived'] is True
    doc=frappe.get_doc('Usage Quarantine Receipt',receipt['receipt'])
    assert doc.payload==raw and doc.payload_digest==hashlib.sha256(raw.encode()).hexdigest()


def test_known_fixed_reset_requires_exact_custody_and_keeps_high_water():
    import hashlib
    from flock_control.metering.quarantine import quarantine
    b=sample();b.update(leg_type='duration',source_id='connection-'+b['connection']+'-duration-2026-11',cumulative='100')
    ledger.accept(b)
    bad={**b,'sequence':'2','cumulative':'19'};raw=json.dumps(bad)
    evidence=dict(rejection_code='counter_reset_requires_generation',fixing_commit='cd241301a8e3ce30318202480c900de5b1580557',payload_sha256=hashlib.sha256(raw.encode()).hexdigest(),prior_high_water=dict(sequence='1',cumulative='100',window_end=b['window_end']))
    request=dict(checkpoint=raw,reason='Reviewed source accumulator deletion fixed by referenced commit',recovery=evidence)
    result=quarantine(request,'operator')
    assert result['quantity']=='0'
    assert ledger.accept(bad)==result
    view=ledger.evidence(dict(project=b['project'],session=frappe.db.get_value('Connection Intent',b['connection'],'session')))
    assert view['watermarks'][0]['cumulative']=='100'
    assert view['quarantine_receipts'][0]['recovery']==evidence
    with pytest.raises(ControlError,match='counter_reset_requires_generation'):
        ledger.accept({**bad,'sequence':'3','cumulative':'28'})
    assert ledger.accept({**bad,'sequence':'4','cumulative':'120'})['accepted']
    with pytest.raises(ControlError,match='quarantine_conflict'):
        quarantine({**request,'recovery':{**evidence,'fixing_commit':'unknown'}},'operator')


@pytest.mark.parametrize('mutation',[None,{'rejection_code':'ambiguous_window'},{'fixing_commit':'unknown'},{'payload_sha256':'0'*64},{'prior_high_water':{'sequence':'1','cumulative':'99','window_end':'unknown'}}])
def test_reset_recovery_refuses_missing_or_unproven_evidence(mutation):
    import hashlib
    from flock_control.metering.quarantine import quarantine
    b=sample();b.update(leg_type='duration',source_id='connection-'+b['connection']+'-duration-2026-11')
    ledger.accept(b)
    raw=json.dumps({**b,'sequence':'2','cumulative':'19'})
    recovery=dict(rejection_code='counter_reset_requires_generation',fixing_commit='cd241301a8e3ce30318202480c900de5b1580557',payload_sha256=hashlib.sha256(raw.encode()).hexdigest(),prior_high_water=dict(sequence='1',cumulative='100',window_end=b['window_end']))
    request=dict(checkpoint=raw,reason='Reviewed known defect')
    if mutation is not None:request['recovery']={**recovery,**mutation}
    with pytest.raises(ControlError,match='invalid_reset_recovery_evidence'):quarantine(request,'operator')
    with pytest.raises(ControlError,match='counter_reset_requires_generation'):ledger.accept(json.loads(raw))

def test_quarantined_source_cursor_is_never_eligible_for_retirement():
    from flock_control.metering.quarantine import quarantine
    b=invalid()
    quarantine(dict(checkpoint=json.dumps(b),reason='Invalid historic clock'),'operator')
    tail={**b,'sequence':'2','window_start':b['window_end'],'waived':True,'reason':'gateway_restart'}
    ledger.accept(tail)
    identity=json.dumps([b[k] for k in ('project','source_id','boot_id','execution_generation','leg_type')],separators=(',',':'))
    assert ledger.dispatch('usage-retirement',dict(sources=[dict(identity=identity,sequence='2')]))==dict(retired=[])
