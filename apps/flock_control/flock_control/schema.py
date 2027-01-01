import json

import frappe
from flock_control.authority.operations import default_session_id
from flock_control.processing import schema as processing_schema

def keep_scheduler_awake():
    from frappe.core.doctype.system_settings.system_settings import clear_system_settings_cache

    frappe.db.set_single_value('System Settings', 'dormant_days', 0)
    clear_system_settings_cache()


def after_migrate():
    processing_schema.migrate()
    for doctype, fields in [
        ('Site Project', ['project']),
        ('Site Project', ['site_uuid', 'environment']),
        ('Provisioning Receipt', ['mapping', 'operation_id']),
        ('Room', ['project', 'room_id']),
        ('Operation', ['project', 'operation_id']),
        ('Session', ['project', 'session_id', 'incarnation']),
        ('Grant', ['token_hash']),
        ('Execution Assignment', ['project', 'session', 'generation']),
        ('Connection Intent', ['project', 'connection_id']),
        ('Usage Generation', ['project', 'source_id', 'boot_id', 'execution_generation', 'leg_type']),
        ('Usage Sequence', ['generation', 'sequence']),
        ('Usage Finalization', ['project', 'period']),
        ('Usage Ledger Entry', ['usage_generation', 'sequence']),
    ]:
        frappe.db.add_unique(doctype, fields)

    for doctype, fields in [
        ('Room', ['has_waiting', 'project']),
        ('Session', ['status', 'project']),
        ('Session', ['status', 'room', 'idle_since']),
        ('Session', ['project', 'room', 'incarnation']),
        ('Usage Ledger Entry', ['project', 'session']),
        ('Usage Ledger Entry', ['project', 'period']),
        ('Usage Ledger Entry', ['project', 'period', 'leg_type', 'disposition']),
        ('Usage Ledger Entry', ['project', 'connection', 'leg_type', 'disposition', 'window_end']),
        ('Usage Revision', ['project', 'period', 'sealed']),
        ('Usage Finalization', ['archived_at', 'hold', 'effective_finalized_at']),
        ('Usage Evidence Archive', ['project', 'session']),
        ('Usage Quarantine Receipt', ['project', 'connection']),
        ('Usage Quarantine Receipt', ['project', 'session']),
        ('Outbox', ['delivered_at', 'topic']),
        ('Outbox', ['delivered_at', 'topic', 'session_id']),
        ('Outbox', ['project']),
        ('Connection Intent', ['project', 'session', 'status', 'expires_at']),
        ('Connection Intent', ['project', 'status', 'expires_at']),
        ('Connection Intent', ['status', 'expires_at']),
        ('Grant', ['project']),
        ('Grant', ['session', 'consumed_at', 'expires_at']),
        ('Backend Credential', ['project']),
        ('Webhook Event', ['room', 'delivered', 'sequence']),
        ('Webhook Event', ['delivered', 'next_at', 'lease_until']),
    ]:
        frappe.db.add_index(doctype, fields)
    frappe.db.sql("""UPDATE `tabRoom` SET has_waiting=1 WHERE has_waiting=0 AND admission LIKE '%"waiting"%'""")
    Outbox = frappe.qb.DocType('Outbox')
    missing = (
        frappe.qb.from_(Outbox)
        .select(Outbox.name, Outbox.project, Outbox.payload)
        .where(Outbox.delivered_at.isnull() & ((Outbox.session_id.isnull()) | (Outbox.session_id == '')))
        .run(as_dict=True)
    )
    for row in missing:
        try:
            payload = json.loads(row.payload or '{}')
        except ValueError:
            continue
        if not isinstance(payload, dict):
            continue
        session_id = payload.get('session') or (default_session_id(row.project, payload['room']) if payload.get('room') else '')
        if session_id:
            frappe.db.set_value('Outbox', row.name, 'session_id', session_id, update_modified=False)
    keep_scheduler_awake()
