import os
from datetime import timedelta

import frappe
import pytest
from frappe.utils import now_datetime

from flock_control.authority.operations import digest, insert
from flock_control.metering import ledger
from flock_control.tests.test_metering_ledger import sample


@pytest.fixture(autouse=True)
def database():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    yield
    frappe.db.rollback()
    frappe.destroy()


def test_retention_respects_topic_and_age():
    from flock_control.metering.retention import _expire_outbox

    project = sample()['project']
    cutoff = now_datetime()
    for name, topic, age in [('expired', 'issue_grant', 1), ('current', 'issue_grant', -1),
                             ('pending', 'close_endpoint', 1), ('unknown', 'future_contract', 1)]:
        insert('Outbox', digest([project, name]), project=project, operation=frappe.db.get_value('Operation', {'project': project}, 'name'), topic=topic, payload='{}')
        frappe.db.set_value('Outbox', digest([project, name]), 'creation', cutoff-timedelta(days=age))
    assert _expire_outbox('issue_grant', 1, cutoff, project=project) == (1, 0)
    assert _expire_outbox('issue_grant', 1, cutoff, project=project) == (0, 0)
    assert _expire_outbox('close_endpoint', 1, cutoff, project=project) == (0, 0)
    assert _expire_outbox('future_contract', 1, cutoff, project=project) == (0, 0)
    assert frappe.db.count('Outbox', {'project': project}) == 3


def test_finalized_retention_archives_only_eligible_detail_and_preserves_retries(monkeypatch):
    from flock_control.metering.finalized_retention import archive_batch

    b = sample()
    project = b['project']
    session = frappe.db.get_value('Connection Intent', b['connection'], 'session')
    period = b['window_end'][:7]
    first = ledger.accept(b)
    tail = {**b, 'sequence': '2', 'waived': True, 'reason': 'unprovable_close_tail'}
    last = ledger.accept(tail)
    revision_args = dict(project=project, period=period, operation_id='seal')
    ledger.revision(revision_args, seal=True)
    original = ledger.evidence(dict(project=project, session=session))
    now = now_datetime()
    frappe.db.set_value('Usage Ledger Entry', first['entry'], 'creation', now-timedelta(days=100))
    finalization = digest([project, period])
    insert('Usage Finalization', finalization, project=project, period=period,
           effective_finalized_at=now-timedelta(days=100), evidence_reference='finalization-approval', hold=1)
    assert archive_batch(finalization, limit=10, now=now) == 0
    monkeypatch.setitem(frappe.conf, 'flock_finalized_usage_retention', True)
    assert archive_batch(finalization, limit=10, now=now) == 0
    frappe.db.set_value('Usage Finalization', finalization, dict(hold=0, effective_finalized_at=now-timedelta(days=89)))
    assert archive_batch(finalization, limit=10, now=now) == 0
    frappe.db.set_value('Usage Finalization', finalization, 'effective_finalized_at', now-timedelta(days=90))
    assert archive_batch(finalization, limit=10, now=now) == 1
    assert not frappe.db.exists('Usage Ledger Entry', first['entry'])
    assert not frappe.db.exists('Usage Sequence', first['entry'])
    assert frappe.db.exists('Usage Ledger Entry', last['entry'])
    assert frappe.db.exists('Usage Sequence', last['entry'])
    assert ledger.accept(b) == first
    assert ledger.accept(tail) == last
    assert ledger.evidence(dict(project=project, session=session)) == original
    assert ledger.accept_batch(dict(checkpoints=[{**b, 'sequence': '3'}]))['error'] == dict(code='source_closed')


def test_revision_and_seal_publish_via_central_without_an_outbox():
    from flock_control.metering.central import Central, FakeCentral

    b = sample()
    ledger.accept(b)
    args = dict(project=b['project'], period=b['window_end'][:7], operation_id='revision')
    first = ledger.revision(args)
    sealed = ledger.revision({**args, 'operation_id': 'seal'}, seal=True)
    assert first['commercial_units'] == sealed['commercial_units']
    assert sealed['quantity'] == '100'
    assert ledger.revision({**args, 'operation_id': 'publish'}) == sealed
    assert not frappe.db.count('Outbox', {'project': b['project'], 'topic': ['in', ['usage_revision', 'usage_seal']]})
    central = FakeCentral(mode='Incremental')
    adapter = Central(central.request, 'test-pilot')
    adapter.enroll('test', None)
    report = dict(service='test', cluster=None, period=args['period'], sequence=1,
                  quantity=sealed['commercial_units']['outbound_gb'])
    assert adapter.report(report)['state'] == 'recorded'
    assert adapter.report(report)['state'] == 'recorded'
    assert len(central.rollups) == 1
