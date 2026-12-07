"""Owned-site HTTP/SQL differential probes; synthetic, no invoice or payment."""
import json
import os
from pathlib import Path
from uuid import uuid4
import frappe
from flock_control.metering.central import Central, PREFIX

ROOT=Path(__file__).resolve().parents[1]
os.chdir(ROOT/'.dev/control-bench/sites')
config=json.loads((ROOT/'.dev/data/central-local.json').read_text())
assert config['url']=='http://central.flock.localhost:8021'
adapter=Central.http(config['url'],config['token'])
results={}
for unit in ('GB','Minutes'):
    for label,quantities,sequences in [
        ('largest_integral',['999999999999'],[1]),
        ('decimal_boundary',['1.0000000005'],[1]),
        ('float_ceiling',['999999999999.999999999'],[1]),
        ('accumulated_overflow',['999999999999','1'],[1,2]),
        ('nonfinite',['NaN'],[1]),('infinity',['Infinity'],[1]),
        ('invalid',['garbage'],[1]),
        ('sequence_limit',['1','1'],[2147483647,2147483648]),
    ]:
        cluster='numeric-'+uuid4().hex
        enrolled=adapter.enroll('flock-incremental-'+unit.lower(),cluster)
        outcomes=[]
        for quantity,sequence in zip(quantities,sequences,strict=True):
            payload=dict(service='Flock Incremental '+unit,quantity=quantity,sequence=sequence,period='2026-10',cluster=cluster)
            try:
                receipt=adapter.request('POST',PREFIX+'report_usage',adapter.headers,payload)
                http='recorded' if receipt.get('recorded') else 'unrecorded'
                status=200
            except Exception as e:
                http=type(e).__name__;status=getattr(e,'code',None)
            frappe.init(site='central.flock.localhost');frappe.connect()
            try:
                rows=frappe.db.sql('select cast(quantity as char) as quantity, sequence from `tabUsage Rollup` where resource_id=%s and period_start=%s',(enrolled['service_subject'],'2026-10-01'),as_dict=True)
                outcomes.append(dict(quantity=quantity,sequence=sequence,http=http,http_status=status,sql=[dict(r) for r in rows]))
            finally: frappe.destroy()
        results[unit+' '+label]=outcomes
for unit in ('GB','Minutes'):
    assert results[unit+' largest_integral'][0]['sql']==[dict(quantity='999999999999.000000000',sequence=1)]
    assert results[unit+' decimal_boundary'][0]['sql']==[dict(quantity='1.000000001',sequence=1)]
    assert results[unit+' float_ceiling'][0]['sql']==[]
    assert results[unit+' accumulated_overflow'][1]['sql']==[dict(quantity='999999999999.000000000',sequence=1)]
    for invalid in ('nonfinite','infinity','invalid'):
        assert results[unit+' '+invalid][0]['http']=='HTTPError'
        assert results[unit+' '+invalid][0]['http_status']==(417 if invalid=='invalid' else 500)
        assert results[unit+' '+invalid][0]['sql']==[]
    assert results[unit+' sequence_limit'][1]['sql']==[dict(quantity='1.000000000',sequence=2147483647)]
path=ROOT/'.dev/data/batch2-central-numeric.json'
path.write_text(json.dumps(results,indent=2)+'\n')
print(json.dumps(results,indent=2))
