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
MAX_WORKERS = 256
DEFAULT_MAX_WORKERS = 32


def max_workers_cap():
    raw = os.environ.get('FLOCK_MAX_NODE_WORKERS', '').strip()
    if raw.isdigit():
        return max(1, min(MAX_WORKERS, int(raw)))
    return DEFAULT_MAX_WORKERS


def placement_enabled():
    return os.environ.get('FLOCK_MEDIA_NODES') == '1'


def _now():
    return datetime.now(UTC).replace(tzinfo=None)


def node_name(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-zA-Z0-9._-]{1,64}', value):
        raise ControlError('invalid_request')
    return value


def _count(value, maximum=1_000_000):
    if type(value) is not int or not 0 <= value <= maximum:
        raise ControlError('invalid_request')
    return value


def _allow_private_nodes():
    return (
        os.environ.get('FLOCK_RECORDING_ALLOW_PRIVATE') == '1'
        or (frappe.conf.get('flock') or {}).get('FLOCK_RECORDING_ALLOW_PRIVATE') in (1, '1', True)
    )


def _block_private_nodes():
    return not _allow_private_nodes() and (
        os.environ.get('FLOCK_RECORDING_BLOCK_PRIVATE') == '1'
        or os.environ.get('FLOCK_PROFILE') == 'public'
    )


def _signaling_url(value):
    from flock_control.authority import webhooks
    try:
        parsed = urlsplit(value if isinstance(value, str) and len(value) <= 140 else '')
        host = parsed.hostname if parsed.port != 0 and parsed.path == '/signal' else None
    except ValueError:
        host = None
    allow_loopback = not _block_private_nodes()
    if (not host or parsed.username or parsed.password or parsed.query or parsed.fragment
            or not (parsed.scheme == 'wss' or (allow_loopback and parsed.scheme == 'ws' and host in ('127.0.0.1', '::1', 'localhost')))):
        raise ControlError('invalid_request')
    if parsed.scheme == 'wss':
        ip = webhooks._parse_ip_literal(host.rstrip('.').lower())
        if ip is not None and (webhooks._is_always_blocked(ip) or (_block_private_nodes() and not ip.is_global)):
            raise ControlError('invalid_request')
    return value


def heartbeat(b):
    node = node_name(b.get('node'))
    release = b.get('release', '')
    if not isinstance(release, str) or len(release) > 140:
        raise ControlError('invalid_request')
    url = _signaling_url(b.get('signaling_url'))
    participants = _count(b.get('participants'))
    workers = _count(b.get('workers'), MAX_WORKERS)
    existing = frappe.db.get_value('Media Node', node, ['signaling_url', 'status'], as_dict=True)
    if existing and existing.signaling_url and existing.signaling_url != url:
        raise ControlError('scope_mismatch')
    seen = None if b.get('stopping') is True else _now()
    frappe.db.sql("""insert into `tabMedia Node`
        (name, creation, modified, owner, modified_by, docstatus, idx,
         status, signaling_url, participants, workers, `release`, heartbeat_at)
        values (%s, NOW(6), NOW(6), 'Administrator', 'Administrator', 0, 0, 'Active', %s, %s, %s, %s, %s)
        on duplicate key update modified=NOW(6),
         signaling_url=if(signaling_url='', values(signaling_url), signaling_url),
         status=if(status='Pending', 'Active', status), participants=values(participants), workers=values(workers),
         `release`=values(`release`), heartbeat_at=values(heartbeat_at)""",
        (node, url, participants, workers, release, seen))
    return dict(status=frappe.db.get_value('Media Node', node, 'status'))


def _authoritative_participants(node_names):
    if not node_names:
        return {}
    now = _now()
    rows = frappe.db.sql("""select a.node_id, count(distinct i.name)
        from `tabConnection Intent` i
        join `tabExecution Assignment` a
          on a.project=i.project and a.session=i.session and a.generation=i.generation
        where i.status in ('intended', 'active') and i.expires_at > %s
          and a.node_id in %s and a.status != 'retired'
        group by a.node_id""", (now, tuple(node_names)))
    counts = {node_id: int(count) for node_id, count in rows}
    sessions_rows = frappe.db.sql("""select node, count(*)
        from `tabSession`
        where status='active' and node in %s
        group by node""", (tuple(node_names),))
    for node_id, count in sessions_rows:
        counts[node_id] = max(counts.get(node_id, 0), int(count))
    return counts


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
        holder = frappe.db.get_value('Media Node', running[0].node_id, ['signaling_url', 'status'], as_dict=True)
        if not holder or not holder.signaling_url or holder.status == 'Retired':
            raise ControlError('media_capacity')
        return holder.signaling_url
    available = frappe.get_all('Media Node',
        filters=dict(status='Active', heartbeat_at=['>', _now() - HEARTBEAT_TIMEOUT], workers=['>', 0]),
        fields=['name', 'signaling_url', 'participants', 'workers', 'max_workers'], limit_page_length=0)
    if not available:
        raise ControlError('media_capacity')
    selected = next((n for n in available if n.name == current), None)
    if selected is None:
        actual = _authoritative_participants([n.name for n in available])
        cap = max_workers_cap()
        selected = min(available, key=lambda n: (
            max(actual.get(n.name, 0), n.participants) / max(1, min(n.workers, n.max_workers or cap)),
            random.random(),
        ))
        frappe.db.set_value('Session', session, 'node', selected.name)
    return selected.signaling_url


def require_owner(project, session, session_node, node):
    if not placement_enabled() or not session_node or session_node == node:
        return
    if not any(a.node_id == node for a in sessions.live_assignments(project, session)):
        raise ControlError('replacement_unavailable')


def owned_sessions(node, pairs):
    """The (project, session) pairs this node may act on.

    While a lease is live its holder owns the Session. Otherwise its assigned node does."""
    if not pairs or frappe.db.get_value('Media Node', node, 'status') == 'Retired':
        return set()
    names = tuple({session for _, session in pairs})
    _, skew = sessions.lease_settings()
    holders = {}
    for session, holder in frappe.db.sql("""select session, node_id from `tabExecution Assignment`
            where session in %s and status != 'retired' and (lease_expires_at is null or lease_expires_at > %s)""",
            (names, _now() - timedelta(seconds=skew))):
        holders.setdefault(session, set()).add(holder)
    owned = {(project, session) for session, project, assigned in
             frappe.db.sql('select name, project, node from tabSession where name in %s', (names,))
             if (node in holders[session] if session in holders else assigned == node)}
    return owned & set(pairs)


def set_status(node, status):
    if status not in STATUSES or not frappe.db.exists('Media Node', node_name(node)):
        raise ControlError('not_found')
    values = dict(status=status)
    if status == 'Retired':
        values['secret_hash'] = ''
    frappe.db.set_value('Media Node', node, values)
    return dict(node=node, status=status)


def configure(node, *, signaling_url=None, recording_url=None, max_workers=None):
    name = node_name(node)
    current = frappe.db.get_value('Media Node', name, 'status')
    if not current:
        raise ControlError('not_found')
    if current == 'Retired':
        raise ControlError('node_retired')
    values = {}
    if signaling_url is not None:
        values['signaling_url'] = '' if signaling_url == '' else _signaling_url(signaling_url)
    if recording_url is not None:
        values['recording_url'] = '' if recording_url == '' else _signaling_url(recording_url)
    if max_workers is not None:
        values['max_workers'] = _count(max_workers, MAX_WORKERS)
    if not values:
        raise ControlError('invalid_request')
    frappe.db.set_value('Media Node', name, values)
    row = frappe.db.get_value('Media Node', name, ['signaling_url', 'recording_url', 'max_workers', 'status'], as_dict=True)
    return dict(node=name, status=row.status, signaling_url=row.signaling_url or '',
                recording_url=row.recording_url or '', max_workers=int(row.max_workers or 0))


def listing():
    rows = frappe.get_all('Media Node', order_by='name', limit_page_length=0,
        fields=['name', 'status', 'signaling_url', 'recording_url', 'participants', 'workers', 'max_workers', 'release', 'heartbeat_at', 'secret_hash'])
    live = dict(frappe.db.sql("""select a.node_id, count(distinct a.session) from `tabExecution Assignment` a
        where a.status != 'retired' and a.lease_expires_at > %s group by a.node_id""", _now()))
    return [dict(row, own_secret=bool(row.pop('secret_hash')), heartbeat_at=str(row.heartbeat_at or ''),
                 live_sessions=live.get(row.name, 0)) for row in rows]
