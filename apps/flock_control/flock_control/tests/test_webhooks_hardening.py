import os
from uuid import uuid4

import frappe
import pytest

from flock_control.authority import enforcement, limits, webhooks
from flock_control.authority.operations import ControlError, insert


@pytest.fixture
def control_site():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    frappe.db.sql('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED')
    frappe.db.rollback()
    yield
    frappe.db.rollback()
    frappe.destroy()


def _make_project(prefix='wh'):
    project = f'{prefix}-{uuid4().hex[:12]}'
    insert('Project', project, status='active', resource_version=0)
    return project


def test_configure_ssrf_guard(control_site, monkeypatch):
    project = _make_project('ssrf')
    secret = 's' * 40
    monkeypatch.delenv('FLOCK_WEBHOOK_ALLOW_PRIVATE', raising=False)
    monkeypatch.delenv('FLOCK_WEBHOOK_BLOCK_PRIVATE', raising=False)

    always_blocked = (
        'http://169.254.169.254/latest/meta-data/',
        'http://2852039166/latest/meta-data/',
        'http://0.0.0.0/hook',
        'http://0.1.2.3/hook',
        'http://[fe80::1]/hook',
        'http://[fec0::1]/hook',
        'http://[::ffff:169.254.169.254]/hook',
        'http://[::ffff:0:169.254.169.254]/hook',
        'http://[64:ff9b::169.254.169.254]/hook',
        'http://[64:ff9b:1::169.254.169.254]/hook',
        'http://[2002:a9fe:a9fe::]/hook',
    )
    for allow_val in (None, '1'):
        if allow_val is None:
            monkeypatch.delenv('FLOCK_WEBHOOK_ALLOW_PRIVATE', raising=False)
        else:
            monkeypatch.setenv('FLOCK_WEBHOOK_ALLOW_PRIVATE', allow_val)
        for blocked in always_blocked:
            with pytest.raises(ControlError) as exc:
                webhooks.configure(project, dict(url=blocked, secret=secret))
            assert exc.value.code == 'invalid_webhook'

    monkeypatch.delenv('FLOCK_WEBHOOK_ALLOW_PRIVATE', raising=False)
    assert webhooks.configure(project, dict(url='http://127.0.0.1:9999/hook', secret=secret))['configured'] is True
    assert webhooks.configure(project, dict(url='http://[::1]:9999/hook', secret=secret))['configured'] is True
    assert webhooks.configure(project, dict(url='https://example.invalid/hook', secret=secret))['configured'] is True

    monkeypatch.setenv('FLOCK_WEBHOOK_BLOCK_PRIVATE', '1')
    for blocked in (
        'http://127.0.0.1:9999/hook',
        'http://2130706433/hook',
        'http://0x7f.1/hook',
        'http://localhost:9999/hook',
        'http://localhost.localdomain/hook',
        'http://metadata/hook',
        'http://app.internal/hook',
        'http://10.0.0.1/hook',
        'http://100.64.0.1/hook',
        'http://[::1]/hook',
        'http://[::ffff:0:127.0.0.1]/hook',
        'http://[64:ff9b::127.0.0.1]/hook',
        'http://[2002:7f00:1::]/hook',
    ):
        with pytest.raises(ControlError) as exc:
            webhooks.configure(project, dict(url=blocked, secret=secret))
        assert exc.value.code == 'invalid_webhook'

    assert webhooks.configure(project, dict(url='https://example.invalid/hook', secret=secret))['configured'] is True


def test_ack_dead_letters_and_unblocks_room(control_site, monkeypatch):
    project = _make_project('dlq')
    monkeypatch.setenv('FLOCK_WEBHOOK_MAX_ATTEMPTS', '2')
    webhooks.configure(project, dict(url='https://example.invalid/hook', secret='k' * 40))

    room = 'room-' + uuid4().hex[:6]
    ev1, ev2 = 'ev1-' + uuid4().hex[:8], 'ev2-' + uuid4().hex[:8]
    webhooks.emit(project, room, 'room_started', dict(session='s1'), event_id=ev1)
    webhooks.emit(project, room, 'room_ended', dict(session='s1'), event_id=ev2)

    claimed = [e for e in webhooks.claim(dict(housekeeping=False))['events'] if e['id'] in (ev1, ev2)]
    assert [e['id'] for e in claimed] == [ev1]
    webhooks.ack(dict(id=ev1, token=claimed[0]['token'], ok=False))
    assert frappe.db.get_value('Webhook Event', ev1, 'delivered') == 0

    frappe.db.set_value('Webhook Event', ev1, 'next_at', 0)
    claimed2 = [e for e in webhooks.claim(dict(housekeeping=False))['events'] if e['id'] in (ev1, ev2)]
    assert [e['id'] for e in claimed2] == [ev1]
    webhooks.ack(dict(id=ev1, token=claimed2[0]['token'], ok=False))
    dlq = frappe.db.get_value('Webhook Event', ev1, ['delivered', 'dead_lettered'], as_dict=True)
    assert (dlq.delivered, dlq.dead_lettered) == (1, 1)

    claimed3 = [e for e in webhooks.claim(dict(housekeeping=False))['events'] if e['id'] in (ev1, ev2)]
    assert [e['id'] for e in claimed3] == [ev2]


def test_claim_skips_housekeeping_when_disabled(control_site, monkeypatch):
    project = _make_project('hk')
    webhooks.configure(project, dict(url='https://example.invalid/hook', secret='m' * 40))
    ev = 'ev-' + uuid4().hex[:8]
    webhooks.emit(project, 'room-1', 'room_started', dict(session='s1'), event_id=ev)

    calls = []
    monkeypatch.setattr(enforcement, 'reconcile_candidates', lambda *a, **kw: calls.append('reconcile'))
    monkeypatch.setattr(limits, 'sweep_budget_alerts', lambda *a, **kw: calls.append('budget'))

    claimed = [e for e in webhooks.claim(dict(housekeeping=False))['events'] if e['id'] == ev]
    assert calls == []
    assert len(claimed) == 1
    assert claimed[0]['headers']['x-flock-idempotency-key'] == ev
    assert claimed[0]['headers']['x-flock-signature']
