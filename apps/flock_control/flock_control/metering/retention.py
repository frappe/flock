"""Bounded Control maintenance for rows outside the delivery contract."""

import json
from datetime import timedelta
from time import monotonic

import frappe
from frappe.utils import get_datetime, now_datetime

from flock_control.authority.delivery import NO_DELIVERY_TOPICS, NOTICE_TOPICS
from flock_control.authority.operations import digest
from flock_control.metering import finalized_retention, receipts

NOTICE_LIFETIME = timedelta(days=1)


def _outbox_batch(topic, limit, cutoff, *, after='', project=None, delivered=False):
    operator = 'IS NOT NULL' if delivered else 'IS NULL'
    index = 'project_index' if project else 'delivered_at_topic_index'
    project_filter = ' AND project=%s' if project else ''
    age_filter = ' AND creation<=%s' if cutoff is not None else ''
    params = (topic, after, *((cutoff,) if cutoff is not None else ()),
              *((project,) if project else ()), limit)
    return frappe.db.sql(f"""SELECT name FROM `tabOutbox`
        FORCE INDEX ({index})
        WHERE delivered_at {operator} AND topic=%s AND name>%s{age_filter}{project_filter}
        ORDER BY name LIMIT %s""", params, as_dict=True)


def _checkpoint_operations(rows):
    if not rows:
        return []
    names = tuple(row.name for row in rows)
    marks = ','.join(['%s'] * len(names))
    return frappe.db.sql(f"""SELECT o.name, o.project, o.operation_id, o.request_digest, o.result,
            s.name AS entry, s.accepted_quantity, s.accepted_disposition,
            q.name AS quarantine, q.payload AS checkpoint
        FROM `tabOperation` o
        LEFT JOIN `tabUsage Sequence` s ON s.name=SUBSTRING(o.operation_id, 7)
        LEFT JOIN `tabUsage Generation` g ON g.name=s.generation
        LEFT JOIN `tabUsage Quarantine Receipt` q
            ON q.name=SUBSTRING(o.operation_id, 7) AND q.project=o.project
        WHERE o.name IN ({marks}) AND o.status='accepted'
            AND (g.project=o.project OR q.name IS NOT NULL)""", names, as_dict=True)


def _verified_checkpoint_operations(rows):
    verified = []
    for row in _checkpoint_operations(rows):
        identity = row.entry or row.quarantine
        if row.operation_id != 'usage-' + identity or row.name != digest([row.project, row.operation_id]):
            continue
        result = json.loads(row.result)
        if not isinstance(result, dict):
            continue
        if row.entry:
            if (row.accepted_quantity is None
                    or result != receipts.accepted(identity, row.accepted_quantity, row.accepted_disposition)):
                continue
        else:
            checkpoint = json.loads(row.checkpoint)
            if (result != receipts.quarantined(identity)
                    or row.request_digest != digest([dict(kind='usage_checkpoint', payload=checkpoint), None])):
                continue
        verified.append(row.name)
    return verified


def _delete_names(table, names):
    if names:
        marks = ','.join(['%s'] * len(names))
        frappe.db.sql(f'DELETE FROM `tab{table}` WHERE name IN ({marks})', names)
        return frappe.db._cursor.rowcount
    return 0


def _expire_outbox(topic, limit, cutoff, *, project=None, delivered=False):
    if topic not in NO_DELIVERY_TOPICS and topic not in NOTICE_TOPICS:
        return 0, 0
    rows = _outbox_batch(topic, limit, cutoff, project=project, delivered=delivered)
    operations = 0
    if topic == 'usage_checkpoint':
        verified = _verified_checkpoint_operations(rows)
        operations = _delete_names('Operation', verified)
    deleted = _delete_names('Outbox', [row.name for row in rows])
    return deleted, operations


def expire_outbox(project, topic, *, limit):
    """Expire one topic batch without committing the caller's transaction."""
    if topic not in NO_DELIVERY_TOPICS:
        return 0
    return _expire_outbox(topic, limit, None, project=project)[0]


def _is_legacy_grant_result(raw):
    try:
        parsed = json.loads(raw or '')
    except ValueError:
        return False
    return (isinstance(parsed, dict)
            and ('encrypted_token' in parsed or 'token' in parsed)
            and isinstance(parsed.get('session'), str)
            and parsed.get('protocol') == 1)


def _expire_grant_operations(limit, cutoff, legacy_after=''):
    rows = frappe.db.sql("""SELECT name FROM `tabOperation`
        WHERE operation_kind='issue_grant' AND creation <= %s
        ORDER BY creation, name LIMIT %s""", (cutoff, limit), as_dict=True)
    deleted = _delete_names('Operation', [row.name for row in rows])
    if len(rows) == limit:
        return deleted, legacy_after, True
    legacy = frappe.db.sql("""SELECT name, result FROM `tabOperation`
        WHERE (operation_kind IS NULL OR operation_kind='') AND creation <= %s AND name > %s
        ORDER BY name LIMIT %s""", (cutoff, legacy_after, min(limit, 500)), as_dict=True)
    to_delete = [row.name for row in legacy if _is_legacy_grant_result(row.result)]
    deleted += _delete_names('Operation', to_delete)
    next_after = legacy[-1].name if legacy else legacy_after
    return deleted, next_after, len(legacy) == min(limit, 500)


def run(*, batch_size=2000, seconds=30, created_before=None):
    """Run from a dedicated maintenance connection, committing each batch.

    The default sweep includes rows of all ages. An explicit site-time timestamp
    restricts the sweep to older rows. A crashed sweep can restart from the
    beginning because it removes only committed, positively classified rows.
    """
    if type(batch_size) is not int or not 1 <= batch_size <= 5000 or not 0 < seconds <= 300:
        raise ValueError('invalid_maintenance_budget')
    deadline = monotonic() + seconds
    cutoff = get_datetime(created_before) if created_before else None
    notice_cutoff = now_datetime() - NOTICE_LIFETIME
    counts = dict(outbox={}, checkpoint_operations=0, grant_operations=0, archived_evidence=0)
    lock_name = 'flock-retention-' + digest(frappe.local.site)[:24]
    frappe.db.sql('SET SESSION innodb_lock_wait_timeout=2')
    frappe.db.sql('SET SESSION lock_wait_timeout=2')
    frappe.db.sql('SET SESSION max_statement_time=5')
    if frappe.db.sql('SELECT GET_LOCK(%s, 0)', lock_name)[0][0] != 1:
        return dict(running=True)
    try:
        for topic in (*NO_DELIVERY_TOPICS, *NOTICE_TOPICS):
            for delivered in (False, True):
                before = min(filter(None, (cutoff, notice_cutoff))) if topic in NOTICE_TOPICS and not delivered else cutoff
                while monotonic() < deadline:
                    rows, operations = _expire_outbox(topic, batch_size, before, delivered=delivered)
                    frappe.db.commit()
                    counts['checkpoint_operations'] += operations
                    if rows:
                        counts['outbox'][topic] = counts['outbox'].get(topic, 0) + rows
                    if rows < batch_size:
                        break
                else:
                    return counts
        grant_cutoff = min(filter(None, (cutoff, notice_cutoff)))
        grant_deadline = min(deadline, monotonic() + max(1.0, seconds / 3))
        legacy_after = ''
        try:
            while monotonic() < grant_deadline:
                deleted_grants, legacy_after, more = _expire_grant_operations(batch_size, grant_cutoff, legacy_after)
                frappe.db.commit()
                counts['grant_operations'] += deleted_grants
                if not more:
                    break
        except Exception as exc:
            frappe.db.rollback()
            print(f'Grant operation retention error: {type(exc).__name__}', flush=True)
        counts['archived_evidence'] = finalized_retention.sweep(deadline=deadline, limit=min(batch_size, 250))
        return counts
    finally:
        frappe.db.rollback()
        frappe.db.sql('SELECT RELEASE_LOCK(%s)', lock_name)
