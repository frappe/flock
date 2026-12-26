"""Tern Nodes: the relay hosts that may ask Control for their own Datum token, and for nothing else (ADR 0066)."""
import hashlib
import re
import secrets

import frappe

from .nodes import node_name
from .operations import ControlError

PREFIX = 'fltn_'
_SECRET = re.compile(PREFIX + r'[a-f0-9]{64}')
_ACTION = 'tern-datum-token'


def _hash(secret):
    return hashlib.sha256(secret.encode()).hexdigest()


def issue_secret(node):
    """Register the node if it is new, and replace its secret. The secret is shown once."""
    secret = PREFIX + secrets.token_hex(32)
    frappe.db.sql("""insert into `tabTern Node`
        (name, creation, modified, owner, modified_by, docstatus, idx, status, secret_hash)
        values (%s, NOW(6), NOW(6), 'Administrator', 'Administrator', 0, 0, 'Active', %s)
        on duplicate key update modified=NOW(6), status='Active', secret_hash=values(secret_hash)""",
        (node_name(node), _hash(secret)))
    return dict(node=node, secret=secret)


def retire(node):
    """The node keeps its row, so Beacon hears that it is gone, but its secret stops working."""
    if not frappe.db.exists('Tern Node', node_name(node)):
        raise ControlError('not_found')
    frappe.db.set_value('Tern Node', node, dict(status='Retired', secret_hash=''))
    return dict(node=node, status='Retired')


def listing():
    return frappe.get_all('Tern Node', fields=['name', 'status'], order_by='name', limit_page_length=0)


def authenticate(secret):
    node = frappe.db.get_value('Tern Node', {'secret_hash': _hash(secret), 'status': 'Active'}) if _SECRET.fullmatch(secret) else None
    if not node:
        raise ControlError('invalid_node_credentials')
    return node


def authorize(node, action, b):
    if action != _ACTION:
        raise ControlError('node_action_denied')
    if not isinstance(b, dict):
        raise ControlError('invalid_request')
    b['node'] = node


confirm = authorize
