from datetime import datetime
import os
import uuid
import frappe
import pytest
from flock_control.tests.test_authority_enforcement import setup
from flock_control.metering import ledger
from flock_control.authority.operations import ControlError

@pytest.fixture(autouse=True)
def database():
    frappe.init(site='control.localhost', sites_path=os.getcwd()); frappe.connect()
    yield
    frappe.db.rollback(); frappe.destroy()

def sample():
    p,c=setup()
    timestamp = str(datetime.now().replace(microsecond=0))
    return dict(project=p, connection=c['connection'], execution_generation='owner', source_id='transport', boot_id='boot', leg_type='direct', sequence='1', cumulative='100', window_start=timestamp, window_end=timestamp)

def test_duplicate_reorder_reset_and_trusted_attribution():
    b=sample()
    assert ledger.accept(b)['quantity']=='100'
    assert ledger.accept(b)['quantity']=='100'
    assert ledger.accept({**b,'sequence':'3','cumulative':'250'})['quantity']=='150'
    assert ledger.accept({**b,'sequence':'2','cumulative':'200'})['quantity']=='0'
    with pytest.raises(ControlError): ledger.accept({**b,'sequence':'4','cumulative':'1'})
    assert ledger.accept({**b,'boot_id':'restart','cumulative':'7'})['quantity']=='7'
    with pytest.raises(ControlError): ledger.accept({**b,'sequence':'5','execution_generation':'forged'})
    with pytest.raises(ControlError): ledger.accept({**b,'cumulative':'101'})
    assert ledger.revision(dict(project=b['project'],period=datetime.fromisoformat(b['window_end']).strftime('%Y-%m'),operation_id='view'))['quantity']=='257'

def test_crash_rollback_waiver_seal_and_immutable_revision():
    b=sample()
    frappe.db.savepoint('crash')
    ledger.accept(b)
    frappe.db.rollback(save_point='crash')
    assert ledger.accept(b)['quantity']=='100'
    assert ledger.accept({**b,'sequence':'2','cumulative':'999','waived':True,'reason':'worker_lost'})['quantity']=='0'
    view=dict(project=b['project'],period=datetime.fromisoformat(b['window_end']).strftime('%Y-%m'),operation_id='revision')
    before=ledger.revision(view)
    assert before['quantity']=='100'
    assert before['synthetic_amount']=='3.00E-7'
    sealed=ledger.revision({**view,'operation_id':'seal'},seal=True)
    assert sealed['sealed']
    assert ledger.accept({**b,'sequence':'3','cumulative':'1200'})['disposition']=='waived'
    assert ledger.revision({**view,'operation_id':'later'})==sealed
    doc=frappe.get_doc('Usage Revision',frappe.get_all('Usage Revision',filters={'project':b['project']},pluck='name')[0])
    doc.payload='{}'
    with pytest.raises(frappe.ValidationError): doc.save(ignore_permissions=True)

def test_duration_unions_transport_and_reconnect_intervals_without_mixing_octets():
    b=sample()
    base=datetime.now().replace(microsecond=0)
    from datetime import timedelta
    def interval(source, start, end):
        return {**b,'source_id':source,'leg_type':'duration','cumulative':str(end-start),
                'window_start':str(base+timedelta(milliseconds=start)),
                'window_end':str(base+timedelta(milliseconds=end))}
    assert ledger.accept(interval('send',0,500))['quantity']=='500'
    assert ledger.accept(interval('recv',200,700))['quantity']=='200'
    assert ledger.accept(interval('reconnect',600,1000))['quantity']=='300'
    ledger.accept(b)
    view=ledger.revision(dict(project=b['project'],period=base.strftime('%Y-%m'),operation_id='duration'))
    assert view['quantity']=='100'
    assert view['connected_milliseconds']=='1000'
    assert view['commercial_units']=={'outbound_gb':'0.0000001','connection_minutes':'0.01666666666666666666666666667','caption_audio_seconds':'0'}
    with pytest.raises(ControlError,match='unbounded_liveness'):
        ledger.accept(interval('gap',0,10001))

def test_duration_excludes_failed_setup_and_windows_beyond_authority():
    from datetime import timedelta
    from flock_control.authority.grants import issue, consume
    b=sample()
    b.update(leg_type='duration',cumulative='500')
    start=datetime.now().replace(microsecond=0)+timedelta(seconds=301)
    with pytest.raises(ControlError,match='outside_authority'):
        ledger.accept({**b,'window_start':str(start),'window_end':str(start+timedelta(milliseconds=500))})
    grant=issue(b['project'],dict(room='room',subject='failed-setup'))
    claims=consume(dict(token=grant['token'],project=b['project'],room='room',protocol=1))
    with pytest.raises(ControlError) as error:
        ledger.accept({**b,'connection':claims['connection']})
    assert error.value.code=='scope_mismatch'

def test_evidence_exports_latest_accepted_event_window_per_source():
    b=sample()
    ledger.accept(b)
    ledger.accept({**b,'sequence':'2','cumulative':'250'})
    session=frappe.db.get_value('Connection Intent',b['connection'],'session')
    def sorted_rows():
        return int(frappe.db.sql("SHOW SESSION STATUS LIKE 'Sort_rows'")[0][1])

    before=sorted_rows()
    view=ledger.dispatch('usage-evidence',dict(project=b['project'],session=session))
    assert sorted_rows()==before
    assert view['direct']=='250'
    assert len(view['watermarks'])==1
    mark=view['watermarks'][0]
    assert mark['sequence']=='2'
    assert mark['cumulative']=='250'
    assert mark['window_end']==b['window_end']
    assert mark['leg_type']=='direct'

def test_coalesced_duration_requires_every_bounded_native_observation():
    from datetime import timedelta
    b=sample();base=datetime.now().replace(microsecond=0)-timedelta(seconds=10)
    points=[str(base+timedelta(milliseconds=i*500)) for i in range(11)]
    row={**b,'leg_type':'duration','cumulative':'5000','window_start':points[0],'window_end':points[-1]}
    with pytest.raises(ControlError,match='unbounded_liveness'): ledger.accept(row)
    with pytest.raises(ControlError,match='unbounded_liveness'):
        ledger.accept({**row,'observations':[points[0],points[-1]]})
    assert ledger.accept({**row,'observations':points})['quantity']=='5000'
    assert ledger.accept({**row,'source_id':'overlapping-transport','observations':points})['quantity']=='0'

def test_retirement_confirms_only_terminal_high_water_and_refuses_reappearance():
    import json
    b=sample()
    identity=json.dumps([b[k] for k in ('project','source_id','boot_id','execution_generation','leg_type')],separators=(',',':'))
    def receipt(sequence): return ledger.dispatch('usage-retirement',dict(sources=[dict(identity=identity,sequence=sequence)]))['retired']
    assert receipt('1')==[]
    ledger.accept(b)
    assert receipt('1')==[]
    tail={**b,'sequence':'2','waived':True,'reason':'unprovable_close_tail'}
    ledger.accept(tail)
    assert receipt('1')==[]
    assert receipt('2')==[dict(identity=identity,sequence='2')]
    assert ledger.accept(b)['quantity']=='100'
    with pytest.raises(ControlError,match='operation_conflict'):
        ledger.accept({**b,'cumulative':'1'})
    with pytest.raises(ControlError,match='source_closed'):
        ledger.accept({**b,'sequence':'3','cumulative':'200'})
    assert ledger.evidence(dict(project=b['project'],session=frappe.db.get_value('Connection Intent',b['connection'],'session')))['direct']=='100'

def test_batch_terminal_guard_preserves_the_committed_prefix():
    b=sample()
    tail={**b,'sequence':'2','waived':True,'reason':'gateway_restart'}
    result=ledger.accept_batch(dict(checkpoints=[b,tail,{**b,'sequence':'3','cumulative':'200'}]))
    assert len(result['results'])==2
    assert result['error']==dict(code='source_closed')
    assert ledger.retirement(dict(sources=[dict(identity=__import__('json').dumps([b[k] for k in ('project','source_id','boot_id','execution_generation','leg_type')],separators=(',',':')),sequence='2')]))['retired']

def test_resumed_duration_with_fresh_boot_keeps_exact_union_without_charging_the_gap():
    from datetime import timedelta
    b=sample();base=datetime.now().replace(microsecond=0)-timedelta(seconds=10)
    b.update(leg_type='duration',cumulative='500',window_start=str(base),window_end=str(base+timedelta(milliseconds=500)))
    assert ledger.accept(b)['quantity']=='500'
    ledger.accept({**b,'sequence':'2','waived':True,'reason':'unprovable_close_tail'})
    resumed={**b,'boot_id':'resumed-span','cumulative':'1000','window_start':str(base+timedelta(seconds=5)),'window_end':str(base+timedelta(milliseconds=5500))}
    assert ledger.accept(resumed)['quantity']=='500'
    with pytest.raises(ControlError,match='source_closed'):ledger.accept({**resumed,'boot_id':b['boot_id'],'sequence':'3'})
    session=frappe.db.get_value('Connection Intent',b['connection'],'session')
    assert ledger.evidence(dict(project=b['project'],session=session))['connected_milliseconds']=='1000'


def test_caption_samples_rate_separately_and_retire_with_terminal_receipt():
    import json
    b = sample()
    caption = {**b, 'source_id': 'caption-source', 'leg_type': 'caption', 'cumulative': '36000'}
    assert ledger.accept(b)['quantity'] == '100'
    assert ledger.accept(caption)['quantity'] == '36000'
    assert ledger.accept(caption)['quantity'] == '36000'
    assert ledger.accept({**caption, 'sequence': '2', 'cumulative': '48000'})['quantity'] == '12000'
    terminal = {**caption, 'sequence': '3', 'cumulative': '48000', 'waived': True, 'reason': 'unprovable_close_tail'}
    assert ledger.accept(terminal)['quantity'] == '0'
    identity = json.dumps([caption[key] for key in ('project', 'source_id', 'boot_id', 'execution_generation', 'leg_type')], separators=(',', ':'))
    assert ledger.retirement(dict(sources=[dict(identity=identity, sequence='3')]))['retired']
    revision = ledger.revision(dict(project=b['project'], period=b['window_end'][:7], operation_id='caption-revision'))
    assert revision['caption_audio_samples'] == '48000'
    assert revision['commercial_units']['caption_audio_seconds'] == '2'
    assert revision['quantity'] == '100'
    assert revision['connected_milliseconds'] == '0'


def test_recording_meter_replays_once_as_composed_seconds():
    item = {**sample(), 'leg_type': 'recording', 'cumulative': '2450'}
    assert ledger.accept(item) == ledger.accept(item)
    view = ledger.revision(dict(project=item['project'], period=item['window_end'][:7], operation_id='recording'))
    assert view['recording_milliseconds'] == '2450'
    assert view['commercial_units']['recording_seconds'] == '2.45'
    assert view['quantity'] == '0'

def test_sfu_egress_and_historical_turn_entries_share_a_period_without_reclassifying_history():
    b = sample()
    assert ledger.accept({**b, 'leg_type': 'turn', 'cumulative': '30'})['quantity'] == '30'
    assert ledger.accept({**b, 'leg_type': 'sfu_egress', 'cumulative': '70'})['quantity'] == '70'
    session = frappe.db.get_value('Connection Intent', b['connection'], 'session')
    evidence = ledger.evidence(dict(project=b['project'], session=session))
    assert (evidence['direct'], evidence['turn'], evidence['sfu_egress']) == ('0', '30', '70')
    revision = ledger.revision(dict(project=b['project'], period=b['window_end'][:7], operation_id='stock-revision'))
    assert revision['quantity'] == '100'
    assert revision['commercial_units']['outbound_gb'] == '0.0000001'
