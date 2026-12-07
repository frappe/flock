"""Replay exact checkpoint acceptance under the caller's Project lock."""

import frappe

from flock_control.authority.operations import ControlError, digest


def accepted(identity, quantity, disposition):
    return dict(accepted=True, entry=identity, quantity=quantity, disposition=disposition)


def quarantined(identity):
    return dict(accepted=True, receipt=identity, quantity='0', disposition='quarantined')


def load(identities):
    receipts = {}
    if identities:
        marks = ','.join(['%s'] * len(identities))
        for row in frappe.db.sql(f"""SELECT name, request_digest, accepted_quantity, accepted_disposition
            FROM `tabUsage Sequence` WHERE name IN ({marks}) FOR UPDATE""", identities, as_dict=True):
            receipts[row.name] = (row.request_digest, accepted(row.name, row.accepted_quantity,
                                  row.accepted_disposition) if row.accepted_quantity is not None else None)
        for row in frappe.db.sql(f"""SELECT name, request_digest FROM `tabUsage Quarantine Receipt`
            WHERE name IN ({marks}) FOR UPDATE""", identities, as_dict=True):
            receipts[row.name] = (row.request_digest, quarantined(row.name))
        for row in frappe.db.sql(f"""SELECT name, request_digest, accepted_quantity, accepted_disposition
            FROM `tabUsage Evidence Archive` WHERE name IN ({marks}) FOR UPDATE""", identities, as_dict=True):
            receipts[row.name] = (row.request_digest, accepted(row.name, row.accepted_quantity, row.accepted_disposition))
    return receipts


def replay(checkpoint, identity, receipt):
    if receipt is None:
        return None
    request_digest, result = receipt
    if request_digest != digest(checkpoint):
        raise ControlError('operation_conflict')
    if result is None:
        raise RuntimeError('missing_checkpoint_receipt')
    return result
