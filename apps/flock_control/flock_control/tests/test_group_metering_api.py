"""Six active members share a session while usage and quarantine commit in parallel."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
import hashlib
import io
import json
import os
import threading

import frappe

from .test_authority_enforcement import setup
from flock_control.authority.grants import issue, consume
from flock_control.authority.enforcement import activate
from flock_control.api import application


def test_group_usage_and_operator_quarantine_keep_member_attribution(tmp_path, monkeypatch):
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    project, first = setup()
    claims = [first]
    for index in range(1, 6):
        grant = issue(project, dict(room='room', subject=f'member-{index}'))
        claim = consume(dict(token=grant['token'], project=project, room='room', protocol=1))
        assert claim['session'] == first['session']
        activate(dict(project=project, connection=claim['connection'], generation='owner'))
        claims.append(claim)
    frappe.db.commit()
    frappe.destroy()
    fleet = 'group-test-fleet-' + '0' * 20
    operator = 'jbop_group_test_operator'
    (tmp_path / 'fleet-secret').write_text(fleet)
    (tmp_path / 'metering-operators.json').write_text(json.dumps({'group-test': hashlib.sha256(operator.encode()).hexdigest()}))
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))

    def request(path, body, token=fleet):
        payload = json.dumps(body).encode()
        status = []
        output = application(dict(HTTP_AUTHORIZATION='Bearer ' + token,
            HTTP_X_FLOCK_PROTOCOL='1', REQUEST_METHOD='POST', PATH_INFO=path,
            CONTENT_LENGTH=str(len(payload)), **{'wsgi.input': io.BytesIO(payload)}),
            lambda value, headers: status.append(value))
        return status[0], json.loads(b''.join(output))

    def parallel(operations):
        barrier = threading.Barrier(len(operations))
        def run(operation):
            barrier.wait(timeout=10)
            return operation()
        with ThreadPoolExecutor(max_workers=len(operations)) as executor:
            return list(executor.map(run, operations))

    now = datetime.now().replace(microsecond=0)
    checkpoints = [dict(project=project, connection=claim['connection'],
        execution_generation='owner', source_id=f'group-transport-{index}',
        boot_id='group-boot', leg_type='direct', sequence='1', cumulative='100',
        window_start=str(now), window_end=str(now)) for index, claim in enumerate(claims)]
    path = '/internal/v1/usage-checkpoint'
    accepted = parallel([lambda b=b: request(path, b) for b in checkpoints])
    assert all(status == '200 OK' and result['quantity'] == '100' for status, result in accepted)
    spoofed = parallel([lambda index=index, b=b: request(path, {**b, 'sequence': '2', 'cumulative': '101', 'connection': claims[(index + 1) % 6]['connection']}) for index, b in enumerate(checkpoints)])
    assert all(status == '403 Forbidden' and result['code'] == 'scope_mismatch' for status, result in spoofed)
    bad = {**checkpoints[0], 'sequence': '2', 'cumulative': '999', 'window_start': str(now + timedelta(seconds=1))}
    next_windows = [{**b, 'sequence': '2', 'cumulative': '150'} for b in checkpoints[1:]]
    results = parallel([lambda: request(path, bad)] + [lambda b=b: request(path, b) for b in next_windows])
    assert results[0][0] == '403 Forbidden' and results[0][1]['code'] == 'ambiguous_window'
    assert all(status == '200 OK' and result['quantity'] == '50' for status, result in results[1:])
    custody = dict(checkpoint=json.dumps(bad), reason='Reviewed group window ambiguity')
    committed = parallel([lambda: request('/operator/v1/usage-quarantine', custody, operator)] +
                         [lambda b=b: request(path, b) for b in next_windows])
    assert all(status == '200 OK' for status, _ in committed)
    status, retired = request(path, bad)
    assert status == '200 OK' and retired['disposition'] == 'quarantined' and retired['quantity'] == '0'
    status, later = request(path, {**checkpoints[0], 'sequence': '3', 'cumulative': '1000'})
    assert status == '200 OK' and later['quantity'] == '1'
    status, evidence = request('/internal/v1/usage-evidence', dict(project=project, session=first['session']))
    assert status == '200 OK' and evidence['direct'] == '851'
    assert len(evidence['watermarks']) == 6
    assert len({row['generation'] for row in evidence['watermarks']}) == 6
    print('GROUP_USAGE_CUSTODY', json.dumps(dict(members=6, parallel_sources=6, quantity='851', quarantined_quantity='0')))
