"""Lists Flock's machines for Beacon, which drops an alert for a machine it does not know (ADR 0066)."""
import hashlib
import hmac
import secrets

import frappe

from flock_control.authority.operations import ControlError
from flock_control.telemetry import CONTROL

PREFIX = 'flbc_'
TOKEN_HASH = 'flock_beacon_token_hash'
STATUSES = {'Pending': 'Pending', 'Active': 'Active', 'Draining': 'Active', 'Retired': 'Terminated'}


def _hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def issue_token():
    """Replace the token that Beacon reads the list with. It is shown once."""
    token = PREFIX + secrets.token_hex(32)
    frappe.db.set_global(TOKEN_HASH, _hash(token))
    return dict(token=token)


def _authenticate(authorization):
    scheme, _, token = authorization.partition(' ') if isinstance(authorization, str) else ('', '', '')
    saved = frappe.db.get_value('DefaultValue', dict(parent='__global', defkey=TOKEN_HASH), 'defvalue')
    if scheme.lower() != 'token' or not saved or not hmac.compare_digest(_hash(token), saved):
        raise ControlError('invalid_beacon_credentials')


def _row(machine, kind, title, status):
    return dict(resource_id=f'flock:{machine}', resource_type=kind, parent_id='', title=title, status=status)


def resources(b):
    """Each machine under the resource ID its telemetry carries. A draining node still runs calls, so it stays Active."""
    _authenticate(b.get('beacon_authorization'))
    nodes = frappe.get_all('Media Node', fields=['name', 'status'], order_by='name', limit_page_length=0)
    return dict(resources=[
        _row(CONTROL, 'Flock Control', 'Flock Control', 'Active'),
        *(_row(node.name, 'Flock Media Node', node.name, STATUSES[node.status]) for node in nodes if node.name.lower() != CONTROL),
    ])
