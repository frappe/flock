import pytest
from flock_control.metering.central import Central, FakeCentral

@pytest.mark.parametrize('mode',['Authoritative','Incremental'])
def test_service_only_duplicate_unknown_report_and_payment(mode):
    fake=FakeCentral(mode=mode)
    adapter=Central(fake.request,'test-pilot')
    adapter.enroll('synthetic-plan','local')
    payload=dict(service='octets',quantity='100',cluster='local',sequence=1,period='2026-11')
    fake.lose_response=True
    assert adapter.report(payload)['state']=='unknown'
    assert adapter.report(payload)['state']=='recorded'
    assert adapter.report(payload)['state']=='recorded'
    assert fake.quantity==100
    assert adapter.payment('checkout')['state']=='pending'
    fake.payment_status='paid'
    assert adapter.payment('checkout')['state']=='succeeded'
    fake.payment_status='Failed'
    assert adapter.payment('checkout')['state']=='failed'
    fake.unavailable=True
    assert adapter.payment('checkout')['state']=='unknown'

def test_readiness_is_a_proposal_not_an_existing_central_route():
    fake=FakeCentral()
    adapter=Central(fake.request,'test-pilot')
    assert adapter.readiness({'sealed':True})=={'state':'unsupported','invoice_ready':False}
    assert fake.calls==[]

def test_authoritative_refuses_decrease_incremental_drops_reorder():
    for mode in ['Authoritative','Incremental']:
        fake=FakeCentral(mode=mode); adapter=Central(fake.request,'test-pilot')
        adapter.enroll('plan',None)
        payload=dict(service='octets',quantity='100',cluster=None,sequence=2,period='2026-11')
        adapter.report(payload)
        result=adapter.report({**payload,'quantity':'20','sequence':1})
        assert fake.quantity==100
        assert result['state']==('unknown' if mode=='Authoritative' else 'recorded')

def test_proposed_invoice_gate_service_only_duplicate_seals_and_unknown_payment():
    from flock_control.metering.central.proposal import InvoiceGate
    gate=InvoiceGate({'octets','connection_ms'})
    with pytest.raises(ValueError,match='awaiting_usage'): gate.draft('2026-11')
    receipt=dict(service='octets',revision='r1',quantity='100',sealed=True)
    gate.seal('2026-11',receipt);gate.seal('2026-11',receipt)
    with pytest.raises(ValueError,match='seal_conflict'): gate.seal('2026-11',{**receipt,'quantity':'101'})
    with pytest.raises(ValueError,match='awaiting_usage'): gate.draft('2026-11')
    gate.seal('2026-11',dict(service='connection_ms',revision='zero',quantity='0',sealed=True))
    invoice=gate.draft('2026-11')
    assert invoice['synthetic_amount']=='0.000000300'
    assert gate.draft('2026-11')==invoice
    assert gate.reconcile_payment('unknown')=='held'
    assert gate.reconcile_payment('pending')=='held'
    assert gate.reconcile_payment('succeeded')=='settled'

@pytest.mark.parametrize('mode',['Authoritative','Incremental'])
def test_first_report_keeps_quantity_and_sequence_even_with_negative_sequence(mode):
    fake=FakeCentral(mode); c=Central(fake.request,'test-pilot'); c.enroll('plan',None)
    p=dict(service='octets',quantity='100',cluster=None,sequence=-2,period='2025-01')
    assert c.report(p)['state']=='recorded'
    assert fake.quantity==100
    assert fake.sequence==-2
    c.report({**p,'quantity':'120','sequence':7})
    assert fake.sequence==(7 if mode=='Incremental' else -2)

def test_global_subscription_deduplicates_different_cluster_hints():
    fake=FakeCentral('Incremental'); c=Central(fake.request,'test-pilot'); c.enroll('plan',None)
    p=dict(service='octets',quantity='100',cluster=None,sequence=1,period='2025-01')
    c.report(p)
    c.report({**p,'cluster':'other-cluster','quantity':'20','sequence':2})
    assert fake.quantity==120
    assert len(fake.rollups)==1

def test_enrollment_receipt_matches_service_api_and_reuses_subscription():
    fake=FakeCentral(); c=Central(fake.request,'test-pilot')
    first=c.enroll('plan',None)
    assert set(first)=={'subscription','service_subject','reused','upgraded','locked_rate','currency'}
    assert first['reused'] is False
    second=c.enroll('plan',None)
    assert second=={**first,'reused':True}

def test_rollup_uses_central_float_conversion_and_nine_decimal_storage():
    fake=FakeCentral(); c=Central(fake.request,'test-pilot'); c.enroll('plan',None)
    p=dict(service='octets',quantity='0.123456789123',cluster=None,sequence=4,period='2025-02')
    assert c.report(p)['state']=='recorded'
    assert fake.quantity==0.123456789

@pytest.mark.parametrize('quantity',['NaN','Infinity','-Infinity','garbage','-1','1000000000000'])
def test_adapter_rejects_quantities_outside_finite_central_storage(quantity):
    c=Central(lambda *args: (_ for _ in ()).throw(AssertionError('invalid input reached Central')),'test-pilot')
    with pytest.raises(ValueError):
        c.report(dict(service='GB',quantity=quantity,cluster=None,sequence=1,period='2026-11'))

@pytest.mark.parametrize('sequence',[-2147483649,2147483648,1.5,True])
def test_adapter_rejects_sequence_outside_central_storage(sequence):
    c=Central(lambda *args: (_ for _ in ()).throw(AssertionError('invalid sequence reached Central')),'test-pilot')
    with pytest.raises(ValueError):
        c.report(dict(service='Minutes',quantity='1',cluster=None,sequence=sequence,period='2026-11'))
