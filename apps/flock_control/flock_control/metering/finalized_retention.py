"""Opt-in archival of detailed evidence covered by an effective finalization."""

import json
from datetime import timedelta
from time import monotonic

import frappe
from frappe.utils import now_datetime

from flock_control.authority.operations import insert, lock

SETTING = 'flock_finalized_usage_retention'
LEDGER_INDEX = 'project_period_name_index'
RETENTION = timedelta(days=90)


def enabled():
    return frappe.conf.get(SETTING) is True


def prepare_index():
    """Build the archive scan index before an operator enables retention."""
    frappe.db.add_index('Usage Ledger Entry', ['project', 'period', 'name'], LEDGER_INDEX)


def archive_batch(finalization, *, limit, now):
    """Archive one page under the Project and finalization row locks.

    Evidence written after effective finalization remains in the live ledger.
    The archive retains the exact original replay and diagnostic evidence.
    """
    if not enabled():
        return 0
    project = frappe.db.get_value('Usage Finalization', finalization, 'project')
    if not project:
        return 0
    lock(project)
    anchor = frappe.get_doc('Usage Finalization', finalization, for_update=True)
    if (anchor.archived_at or anchor.hold or not anchor.evidence_reference
            or anchor.effective_finalized_at > now - RETENTION
            or not frappe.db.exists('Usage Revision', dict(project=project, period=anchor.period, sealed=1))):
        return 0

    rows = frappe.db.sql("""SELECT l.*, s.request_digest AS replay_digest, s.accepted_quantity, s.accepted_disposition
        FROM `tabUsage Ledger Entry` l
        LEFT JOIN `tabUsage Sequence` s ON s.name=l.name
        WHERE l.project=%s AND l.period=%s AND l.name>%s AND l.creation<=%s
        ORDER BY l.name LIMIT %s""", (project, anchor.period, anchor.archive_cursor or '',
                                     anchor.effective_finalized_at, limit), as_dict=True)
    moved = []
    high_water = {}
    for row in rows:
        request_digest = row.pop('replay_digest')
        quantity = row.pop('accepted_quantity')
        disposition = row.pop('accepted_disposition')
        if quantity is None or row.reason in ('gateway_restart', 'unprovable_close_tail'):
            continue
        if row.usage_generation not in high_water:
            high_water[row.usage_generation] = frappe.db.sql("""SELECT MAX(CAST(sequence AS UNSIGNED))
                FROM `tabUsage Ledger Entry` WHERE usage_generation=%s""", row.usage_generation)[0][0]
        if int(row.sequence) >= high_water[row.usage_generation]:
            continue
        insert('Usage Evidence Archive', row.name, project=project, session=row.session,
               request_digest=request_digest, accepted_quantity=quantity, accepted_disposition=disposition,
               payload=json.dumps(row, default=str))
        moved.append(row.name)
    if moved:
        frappe.db.delete('Usage Ledger Entry', {'name': ['in', moved]})
        frappe.db.delete('Usage Sequence', {'name': ['in', moved]})
    fields = dict(archive_cursor=rows[-1].name) if rows else {}
    if len(rows) < limit:
        fields['archived_at'] = now
    frappe.db.set_value('Usage Finalization', finalization, fields)
    return len(moved)


def sweep(*, deadline, limit):
    if not enabled():
        return 0
    if not frappe.db.has_index('tabUsage Ledger Entry', LEDGER_INDEX):
        raise RuntimeError('prepare_finalized_usage_retention_index')
    now = now_datetime()
    count = 0
    while monotonic() < deadline:
        anchors = frappe.db.sql("""SELECT f.name FROM `tabUsage Finalization` f
            WHERE f.archived_at IS NULL AND f.hold=0 AND f.effective_finalized_at<=%s
            AND f.evidence_reference<>'' AND EXISTS (
                SELECT 1 FROM `tabUsage Revision` r WHERE r.project=f.project AND r.period=f.period AND r.sealed=1
            ) ORDER BY f.effective_finalized_at LIMIT 20""", now - RETENTION)
        if not anchors:
            break
        progressed = False
        for (anchor,) in anchors:
            if monotonic() >= deadline:
                break
            before = frappe.db.get_value('Usage Finalization', anchor, ['archive_cursor', 'archived_at'])
            count += archive_batch(anchor, limit=limit, now=now)
            after = frappe.db.get_value('Usage Finalization', anchor, ['archive_cursor', 'archived_at'])
            progressed |= before != after
            frappe.db.commit()
        if not progressed:
            break
    return count
