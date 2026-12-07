"""Opt-in real-call fixture and sealed publication verification; local sites only."""
import hashlib
import json
import os
import secrets
import sys
from pathlib import Path
from uuid import uuid4
from decimal import Decimal

import frappe
from flock_control.metering.central import Central, PREFIX
from flock_control.metering.ledger import OCTET_UNITS, revision
from flock_control.authority.operations import insert

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT / '.dev/control-bench/sites')
os.umask(0o077)
action, project = sys.argv[1:]
assert project.startswith('central-')
frappe.init(site='control.localhost')
frappe.connect()
try:
    if action == 'prepare':
        secret = secrets.token_hex(32)
        insert('Project', project, resource_version=0, status='active')
        hashed = hashlib.sha256(secret.encode()).hexdigest()
        insert('Backend Credential', hashed, project=project, secret_hash=hashed, status='active')
        path = ROOT / f'.dev/data/backend-{project}.json'
        path.write_text(json.dumps(dict(id=project, secret=secret)))
        path.chmod(0o600)
        frappe.db.commit()
    elif action == 'cleanup':
        import re
        from flock_control.benchmark_cleanup import pending_projects,delete_project_rows
        from flock_control.authority.operations import lock
        if not re.fullmatch(r'central-[0-9a-f-]{36}',project):raise ValueError('not_a_central_fixture')
        path=ROOT / f'.dev/data/backend-{project}.json'
        credential=json.loads(path.read_text())
        assert credential['id']==project
        lock(project)
        hashed=hashlib.sha256(credential['secret'].encode()).hexdigest()
        assert frappe.db.get_value('Backend Credential',hashed,'project')==project
        assert not frappe.db.exists('Site Project',dict(project=project))
        gateway_data = Path(os.environ.get('FLOCK_DATA_DIR', ROOT / '.dev/data'))
        pilot_data = ROOT / '.dev/suite-pilot/data'
        if any(project in pending_projects(path) for path in (gateway_data, pilot_data)):
            print('retained_pending');sys.exit(0)
        delete_project_rows(project);frappe.db.commit();path.unlink()
        print('cleaned')
    elif action == 'quantity':
        rows = frappe.get_all('Usage Ledger Entry', filters=dict(project=project,unit=['in', OCTET_UNITS]), pluck='quantity')
        print(sum(int(q) for q in rows))
    elif action == 'publish':
        period = frappe.utils.nowdate()[:7]
        first = revision(dict(project=project, period=period, operation_id=str(uuid4())))
        seal = revision(dict(project=project, period=period, operation_id=str(uuid4())), seal=True)
        assert first['quantity'] == seal['quantity'] and seal['sealed']
        assert int(seal['quantity']) > 50000
        frappe.db.commit()
        frappe.destroy()
        config = json.loads((ROOT / '.dev/data/central-local.json').read_text())
        adapter = Central.http(config['url'], config['token'])
        results = {}
        for family in ('Authoritative GB','Incremental GB','Authoritative Minutes','Incremental Minutes'):
            mode,unit=family.split()
            quantity=Decimal(seal['commercial_units']['outbound_gb' if unit=='GB' else 'connection_minutes']).quantize(Decimal('0.000000001'))
            assert quantity>0
            service = 'Flock ' + family
            payload = dict(service=service, quantity=str(quantity), cluster=None, sequence=7, period=period)
            frappe.init(site='central.flock.localhost'); frappe.connect()
            subject = config['subscriptions'][family]['service_subject']
            def total(subject=subject):
                rows = frappe.get_all('Usage Rollup', filters=dict(resource_id=subject, period_start=period+'-01'), fields=['quantity','sequence'])
                return rows[0] if rows else frappe._dict(quantity=0, sequence=0)
            before = total()
            baseline = Decimal(str(before.quantity))
            payload['sequence'] = int(before.sequence) + 1
            if mode == 'Authoritative': payload['quantity'] = str(baseline + quantity)
            frappe.destroy()
            def used(service=service):
                return Decimal(str(adapter.request('GET', PREFIX+'check_service_allowance', adapter.headers, dict(service=service))['used']))
            expected_first = baseline + quantity
            assert adapter.report(payload)['state'] == 'recorded'
            assert abs(used()-expected_first)<=Decimal('0.000000001')
            assert adapter.report(payload)['state'] == 'recorded'
            assert abs(used()-expected_first)<=Decimal('0.000000001')
            lost = {**payload, 'sequence':payload['sequence']+1}
            if mode == 'Authoritative': lost['quantity'] = str(Decimal(payload['quantity']) + quantity)
            def lose_response(*args):
                adapter.request(*args)
                raise TimeoutError('simulated loss after successful HTTP response')
            assert Central(lose_response, config['token']).report(lost)['state'] == 'unknown'
            assert abs(used()-(baseline+2*quantity))<=Decimal('0.000000001')
            assert adapter.report(lost)['state'] == 'recorded'
            assert abs(used()-(baseline+2*quantity))<=Decimal('0.000000001')
            frappe.init(site='central.flock.localhost'); frappe.connect()
            after = total()
            expected = baseline + 2 * quantity
            assert Decimal(str(after.quantity)) == expected, (after, expected)
            results[family] = dict(baseline=baseline, first=expected_first, duplicate=expected_first, after=Decimal(str(after.quantity)), expected=expected,
                                 first_and_duplicate='recorded', lost='unknown', retry='recorded', sequence=after.sequence)
            frappe.destroy()
        evidence = dict(project=project, revision=first, seal=seal, results=results)
        path = ROOT / f'.dev/data/central-flow-{project}.json'
        path.write_text(json.dumps(evidence, indent=2,default=str)+'\n')
        print(json.dumps(evidence,default=str))
    else:
        raise ValueError(action)
finally:
    frappe.destroy()
