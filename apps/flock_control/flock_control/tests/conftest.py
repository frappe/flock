import os
import uuid

import frappe
import pytest

from flock_control.authority import sessions, webhooks
from flock_control.authority.operations import insert


def _connect():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    frappe.db.sql('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED')


@pytest.fixture
def session():
    frappe.init(site='control.localhost', sites_path=os.getcwd())
    frappe.connect()
    project = uuid.uuid4().hex
    insert('Project', project, status='active', resource_version=0)
    selected = sessions.ensure(project, dict(room='room', operation_id='ensure'))
    yield dict(
        project=project,
        session=selected['session'],
        room='room',
        pool=project,
        gateway=uuid.uuid4().hex,
        url='ws://127.0.0.1:8300/processing',
        run=uuid.uuid4().hex,
    )
    frappe.db.rollback()
    frappe.destroy()


@pytest.fixture()
def storm_room():
    _connect()
    project = 'test-' + uuid.uuid4().hex
    insert('Project', project, status='active', resource_version=0)
    frappe.db.commit()
    frappe.destroy()
    return project, 'storm'


@pytest.fixture
def webhooks_claimed_first(monkeypatch):
    def insert_oldest(doctype, name, **values):
        inserted = insert(doctype, name, **values)
        if doctype == 'Webhook Event':
            frappe.db.sql("update `tabWebhook Event` set creation='2000-01-01' where name=%s", name)
        return inserted

    monkeypatch.setattr(webhooks, 'insert', insert_oldest)
