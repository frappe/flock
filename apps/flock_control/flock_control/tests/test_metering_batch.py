"""Ordered delivery through the real authenticated WSGI transaction boundary."""
import io
import json
import os
from datetime import datetime, timedelta
import frappe
import pytest
from flock_control.tests.test_metering_ledger import sample


@pytest.fixture(autouse=True)
def database():
    frappe.init(site='control.localhost', sites_path=os.getcwd()); frappe.connect()
    yield
    frappe.db.rollback(); frappe.destroy()


def test_batch_commits_only_accepted_prefix_and_cannot_pass_uncommitted_quarantine(tmp_path, monkeypatch):
    from flock_control.api import application
    from flock_control.metering.quarantine import quarantine
    b = sample()
    bad = {**b, 'sequence': '2', 'cumulative': '999',
           'window_start': str(datetime.fromisoformat(b['window_end']) + timedelta(seconds=1))}
    later = {**b, 'sequence': '3', 'cumulative': '1000'}
    session = frappe.db.get_value('Connection Intent', b['connection'], 'session')
    frappe.db.commit()
    (tmp_path/'fleet-secret').write_text('batch-test-fleet-' + '0' * 20)
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))

    def request(method, body):
        payload = json.dumps(body).encode(); status = []
        result = application(dict(HTTP_AUTHORIZATION='Bearer batch-test-fleet-' + '0' * 20,
            HTTP_X_FLOCK_PROTOCOL='1', REQUEST_METHOD='POST',
            PATH_INFO='/internal/v1/'+method, CONTENT_LENGTH=str(len(payload)),
            **{'wsgi.input': io.BytesIO(payload)}), lambda value, headers: status.append(value))
        frappe.init(site='control.localhost', sites_path=os.getcwd()); frappe.connect()
        assert status == ['200 OK']
        return json.loads(b''.join(result))

    batch = dict(checkpoints=[b, bad, later])
    first = request('usage-checkpoints', batch)
    assert len(first['results']) == 1 and first['results'][0]['quantity'] == '100'
    assert first['error']['code'] == 'ambiguous_window'
    assert request('usage-checkpoints', batch) == first
    assert not frappe.db.count('Operation', {'project': b['project'], 'operation_id': ['like', 'usage-%']})
    assert not frappe.db.count('Outbox', {'project': b['project'], 'topic': 'usage_checkpoint'})
    def view():
        return request('usage-evidence', dict(project=b['project'], session=session))
    assert view()['direct'] == '100' and view()['watermarks'][0]['sequence'] == '1'
    receipt_request = dict(checkpoint=json.dumps(bad), reason='Unprovable historical window')
    quarantine(receipt_request, 'batch-test-operator')
    frappe.db.rollback()
    assert request('usage-checkpoints', batch) == first
    quarantine(receipt_request, 'batch-test-operator'); frappe.db.commit()
    accepted = request('usage-checkpoints', batch)
    assert len(accepted['results']) == 3 and 'error' not in accepted
    assert accepted['results'][1]['disposition'] == 'quarantined'
    assert accepted['results'][1]['quantity'] == '0'
    assert accepted['results'][2]['quantity'] == '1'
    assert request('usage-checkpoints', batch) == accepted
    assert view()['direct'] == '101'
    print('METER_BATCH_CUSTODY', json.dumps(dict(prefix=1, rejected='ambiguous_window',
          uncommitted_receipt_blocks=True, committed_quantity='101', quarantined_quantity='0')))


def test_larger_batch_keeps_exact_retry_and_stops_at_first_rejection():
    from flock_control.metering.ledger import accept_batch
    b = sample()
    rows = [{**b, 'sequence': str(i), 'cumulative': str(i*100)} for i in range(1, 129)]
    result = accept_batch(dict(checkpoints=rows))
    assert len(result['results']) == 128
    assert sum(int(r['quantity']) for r in result['results']) == 12800
    assert accept_batch(dict(checkpoints=rows)) == result
    next_row = {**b, 'sequence': '129', 'cumulative': '12900'}
    assert accept_batch(dict(checkpoints=[next_row]))['results'][0]['quantity'] == '100'
    changed = [{**rows[0], 'cumulative': '101'}, *rows[1:]]
    assert accept_batch(dict(checkpoints=changed)) == dict(results=[], error=dict(code='operation_conflict'))
    from flock_control.authority.operations import ControlError
    with pytest.raises(ControlError, match='invalid_request'):
        accept_batch(dict(checkpoints=[*rows, rows[-1]]))


def test_batch_projection_handles_reordering_and_counter_reset_without_losing_prefix():
    from flock_control.metering.ledger import accept_batch
    b = sample()
    rows = [{**b, 'sequence': str(seq), 'cumulative': str(total)}
            for seq, total in [(1, 100), (3, 300), (2, 200), (4, 400), (5, 1), (6, 600)]]
    result = accept_batch(dict(checkpoints=rows))
    assert [r['quantity'] for r in result['results']] == ['100', '200', '0', '100']
    assert result['error']['code'] == 'counter_reset_requires_generation'
    assert accept_batch(dict(checkpoints=rows)) == result


def test_checkpoint_storage_failure_rolls_back_receipt_and_ledger(monkeypatch):
    from flock_control.metering import ledger
    b = sample()
    frappe.db.savepoint('checkpoint_failure')
    write = frappe.db.bulk_insert
    def fail(kind, *args, **kwargs):
        if kind == 'Usage Ledger Entry':
            raise RuntimeError('injected receipt storage failure')
        return write(kind, *args, **kwargs)
    monkeypatch.setattr(frappe.db, 'bulk_insert', fail)
    with pytest.raises(RuntimeError, match='injected receipt storage failure'):
        ledger.accept_batch(dict(checkpoints=[b]))
    frappe.db.rollback(save_point='checkpoint_failure')
    monkeypatch.setattr(frappe.db, 'bulk_insert', write)
    accepted = ledger.accept_batch(dict(checkpoints=[b]))
    assert accepted['results'][0]['quantity'] == '100'
    assert ledger.accept_batch(dict(checkpoints=[b])) == accepted


def test_batch_duration_unions_staged_rows_and_replays_an_in_request_duplicate():
    from flock_control.metering.ledger import accept_batch, revision
    b = {**sample(), 'leg_type': 'duration', 'cumulative': '500'}
    start = datetime.fromisoformat(b['window_start'])
    a = {**b, 'source_id': 'a', 'window_start': str(start), 'window_end': str(start+timedelta(milliseconds=500))}
    overlap = {**b, 'source_id': 'b', 'window_start': str(start+timedelta(milliseconds=250)), 'window_end': str(start+timedelta(milliseconds=750))}
    result = accept_batch(dict(checkpoints=[a, a, overlap]))
    assert [r['quantity'] for r in result['results']] == ['500', '500', '250']
    assert accept_batch(dict(checkpoints=[a, a, overlap])) == result
    view = revision(dict(project=b['project'], period=start.strftime('%Y-%m'), operation_id='union-batch'))
    assert view['connected_milliseconds'] == '750'


@pytest.mark.parametrize('field,value', [('source_id', None), ('boot_id', ''), ('source_id', 123), ('boot_id', 'x'*141)])
def test_batch_validates_identity_before_internal_append(field, value):
    from flock_control.metering.ledger import accept_batch
    b = sample()
    result = accept_batch(dict(checkpoints=[b, {**b, 'sequence': '2', field: value}]))
    assert len(result['results']) == 1
    assert result['results'][0]['quantity'] == '100'
    assert result['error']['code'] == 'invalid_request'


def test_batch_prefetch_skips_malformed_later_window_end_and_keeps_valid_prefix():
    from flock_control.metering.ledger import accept_batch
    b = sample()
    rejected = {**b, 'sequence': '2', 'cumulative': '1'}
    malformed = {**b, 'sequence': '3', 'cumulative': '300', 'window_end': ''}
    result = accept_batch(dict(checkpoints=[b, rejected, malformed]))
    assert len(result['results']) == 1
    assert result['results'][0]['quantity'] == '100'
    assert result['error']['code'] == 'counter_reset_requires_generation'
    direct = accept_batch(dict(checkpoints=[b, {**b, 'sequence': '2', 'cumulative': '200', 'window_end': ''}]))
    assert len(direct['results']) == 1
    assert direct['results'][0]['quantity'] == '100'
    assert direct['error']['code'] == 'ambiguous_window'


def test_batch_preserves_project_version_fences_for_new_prefix_and_replays():
    from flock_control.metering.ledger import accept_batch
    from flock_control.authority.operations import execute, ControlError
    b = sample(); initial = frappe.db.get_value('Project', b['project'], 'resource_version') or 0
    second = {**b, 'sequence': '2', 'cumulative': '200'}
    bad = {**b, 'sequence': '3', 'cumulative': '1'}
    result = accept_batch(dict(checkpoints=[b, b, second, bad]))
    assert len(result['results']) == 3 and result['error']['code'] == 'counter_reset_requires_generation'
    assert accept_batch(dict(checkpoints=[b, b, second, bad])) == result
    with pytest.raises(ControlError, match='version_conflict'):
        execute(b['project'], 'wrong-version', dict(kind='issue_grant'), initial+1, dict)
    assert execute(b['project'], 'right-version', dict(kind='issue_grant'), initial+2, lambda: dict(accepted=True)) == dict(accepted=True)


def test_prefetched_metadata_does_not_authorize_a_foreign_connection():
    from flock_control.metering.ledger import accept_batch
    b = sample(); other = sample()
    result = accept_batch(dict(checkpoints=[b, {**b, 'sequence': '2', 'connection': other['connection']}]))
    assert len(result['results']) == 1 and result['results'][0]['quantity'] == '100'
    assert result['error']['code'] == 'scope_mismatch'


def test_legacy_prefix_backfill_preserves_result_conflict_and_retirement():
    from flock_control.authority.operations import canonical, digest, insert
    from flock_control.metering import ledger, retention

    b = sample()
    tail = {**b, 'sequence': '2', 'waived': True, 'reason': 'unprovable_close_tail'}
    first = ledger.accept_batch(dict(checkpoints=[b, tail]))
    for checkpoint, result in zip([b, tail], first['results'], strict=True):
        entry = result['entry']
        operation_id = 'usage-' + entry
        operation = digest([b['project'], operation_id])
        frappe.db.set_value('Usage Sequence', entry, dict(accepted_quantity=None, accepted_disposition=None))
        insert('Operation', operation, project=b['project'], operation_id=operation_id,
               request_digest=digest([dict(kind='usage_checkpoint', payload=checkpoint), None]),
               status='accepted', result=canonical(result))
        insert('Outbox', operation, project=b['project'], operation=operation, topic='usage_checkpoint',
               payload=canonical(result))
    with pytest.raises(RuntimeError, match='missing_checkpoint_receipt'):
        ledger.accept_batch(dict(checkpoints=[b, tail]))
    from flock_control.metering.migrations.checkpoint_receipts import copy_receipts
    from flock_control.benchmark_cleanup import delete_project_rows

    frappe.db.commit()
    try:
        assert copy_receipts(project=b['project']) == 2
        assert copy_receipts(project=b['project']) == 0
        assert retention.expire_outbox(b['project'], 'usage_checkpoint', limit=10) == 2
        assert not frappe.db.count('Operation', {'project': b['project'], 'operation_id': ['like', 'usage-%']})
        assert ledger.accept_batch(dict(checkpoints=[b, tail])) == first
        assert ledger.accept_batch(dict(checkpoints=[{**b, 'cumulative': '101'}])) == dict(
            results=[], error=dict(code='operation_conflict'))
        source = dict(identity=json.dumps([b[k] for k in ('project', 'source_id', 'boot_id',
            'execution_generation', 'leg_type')]), sequence='2')
        assert ledger.retirement(dict(sources=[source])) == dict(retired=[source])
        assert ledger.accept_batch(dict(checkpoints=[{**tail, 'sequence': '3'}])) == dict(
            results=[], error=dict(code='source_closed'))
    finally:
        frappe.db.rollback()
        delete_project_rows(b['project'])
        frappe.db.commit()
