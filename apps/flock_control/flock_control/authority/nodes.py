"""Media Nodes: which gateways exist, and which one owns each Session."""
import os
import random
import re
from datetime import UTC, datetime, timedelta
from urllib.parse import urlsplit

import frappe

from . import sessions
from .operations import ControlError

HEARTBEAT_TIMEOUT = timedelta(seconds=15)
STATUSES = ('Active', 'Draining', 'Retired')


def placement_enabled():
    return os.environ.get('FLOCK_MEDIA_NODES') == '1'


def _now():
    return datetime.now(UTC).replace(tzinfo=None)


def node_name(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-zA-Z0-9._-]{1,64}', value):
        raise ControlError('invalid_request')
    return value


def _count(value):
    if type(value) is not int or not 0 <= value <= 1_000_000:
        raise ControlError('invalid_request')
    return value


def _signaling_url(value):
    try:
        parsed = urlsplit(value if isinstance(value, str) and len(value) <= 140 else '')
        host = parsed.hostname if parsed.port != 0 and parsed.path == '/signal' else None
    except ValueError:
        host = None
    if (not host or parsed.username or parsed.password or parsed.query or parsed.fragment
            or not (parsed.scheme == 'wss' or (parsed.scheme == 'ws' and host in ('127.0.0.1', '::1', 'localhost')))):
        raise ControlError('invalid_request')
    return value


def heartbeat(b):
    node = node_name(b.get('node'))
    release = b.get('release', '')
    if not isinstance(release, str) or len(release) > 140:
        raise ControlError('invalid_request')
    seen = None if b.get('stopping') is True else _now()
    frappe.db.sql("""insert into `tabMedia Node`
        (name, creation, modified, owner, modified_by, docstatus, idx,
         status, signaling_url, participants, workers, `release`, heartbeat_at)
        values (%s, NOW(6), NOW(6), 'Administrator', 'Administrator', 0, 0, 'Active', %s, %s, %s, %s, %s)
        on duplicate key update modified=NOW(6), signaling_url=values(signaling_url),
         status=if(status='Pending', 'Active', status), participants=values(participants), workers=values(workers),
         `release`=values(`release`), heartbeat_at=values(heartbeat_at)""",
        (node, _signaling_url(b.get('signaling_url')), _count(b.get('participants')),
         _count(b.get('workers')), release, seen))
    return dict(status=frappe.db.get_value('Media Node', node, 'status'))


def place(project, session):
    """Return the owning node's signaling URL. Caller holds the Room and Session locks.

    A Session keeps its node while that node may still run it. Once every lease has
    ended it moves, unless its node is Active and reporting."""
    if not placement_enabled():
        return None
    current = frappe.db.get_value('Session', session, 'node')
    running = sessions.live_assignments(project, session)
    if running:
        if running[0].node_id != current:
            frappe.db.set_value('Session', session, 'node', running[0].node_id)
        signaling_url = frappe.db.get_value('Media Node', running[0].node_id, 'signaling_url')
        if not signaling_url:
            raise ControlError('media_capacity')
        return signaling_url
    available = frappe.get_all('Media Node',
        filters=dict(status='Active', heartbeat_at=['>', _now() - HEARTBEAT_TIMEOUT], workers=['>', 0]),
        fields=['name', 'signaling_url', 'participants', 'workers'], limit_page_length=0)
    if not available:
        raise ControlError('media_capacity')
    selected = next((n for n in available if n.name == current), None)
    if selected is None:
        selected = min(available, key=lambda n: (n.participants / n.workers, random.random()))
        frappe.db.set_value('Session', session, 'node', selected.name)
    return selected.signaling_url


def require_owner(project, session, session_node, node):
    if not placement_enabled() or not session_node or session_node == node:
        return
    if not any(a.node_id == node for a in sessions.live_assignments(project, session)):
        raise ControlError('replacement_unavailable')


def owned_sessions(node, pairs):
    """The (project, session) pairs this node may act on.

    While a lease is live its holder owns the Session. Otherwise its assigned node does,
    and any node may take a Session that has none."""
    if not pairs:
        return set()
    names = tuple({session for _, session in pairs})
    _, skew = sessions.lease_settings()
    holders = {}
    for session, holder in frappe.db.sql("""select session, node_id from `tabExecution Assignment`
            where session in %s and status != 'retired' and (lease_expires_at is null or lease_expires_at > %s)""",
            (names, _now() - timedelta(seconds=skew))):
        holders.setdefault(session, set()).add(holder)
    placed = placement_enabled()
    owned = {(project, session) for session, project, assigned in
             frappe.db.sql('select name, project, node from tabSession where name in %s', (names,))
             if (node in holders[session] if session in holders else not placed or not assigned or assigned == node)}
    return owned & set(pairs)


def set_status(node, status):
    if status not in STATUSES or not frappe.db.exists('Media Node', node_name(node)):
        raise ControlError('not_found')
    frappe.db.set_value('Media Node', node, 'status', status)
    return dict(node=node, status=status)


def listing():
    rows = frappe.get_all('Media Node', order_by='name', limit_page_length=0,
        fields=['name', 'status', 'signaling_url', 'participants', 'workers', 'release', 'heartbeat_at', 'secret_hash'])
    live = dict(frappe.db.sql("""select a.node_id, count(distinct a.session) from `tabExecution Assignment` a
        where a.status != 'retired' and a.lease_expires_at > %s group by a.node_id""", _now()))
    return [dict(row, own_secret=bool(row.pop('secret_hash')), heartbeat_at=str(row.heartbeat_at or ''),
                 live_sessions=live.get(row.name, 0)) for row in rows]
