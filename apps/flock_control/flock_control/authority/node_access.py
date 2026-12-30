"""What a Media Node may ask for with its own secret: only what its own Sessions need."""
import hashlib
import json
import os
import re
import secrets

import frappe

from . import nodes
from .operations import ControlError, digest

PREFIX = 'flnd_'
_SECRET = re.compile(PREFIX + r'[a-f0-9]{64}')


def _hash(secret):
    return hashlib.sha256(secret.encode()).hexdigest()


def issue_secret(node, *, signaling_url=None, recording_url=None, max_workers=None):
    """Register the node if it is new, and replace its secret. The secret is shown once."""
    name = nodes.node_name(node)
    if frappe.db.get_value('Media Node', name, 'status') == 'Retired':
        raise ControlError('node_retired')
    validated_url = nodes._signaling_url(signaling_url) if signaling_url is not None else None
    validated_rec = nodes._signaling_url(recording_url) if recording_url is not None else None
    validated_workers = nodes._count(max_workers, nodes.MAX_WORKERS) if max_workers is not None else None
    secret = PREFIX + secrets.token_hex(32)
    frappe.db.sql("""insert into `tabMedia Node`
        (name, creation, modified, owner, modified_by, docstatus, idx, status, signaling_url, recording_url, max_workers, secret_hash)
        values (%s, NOW(6), NOW(6), 'Administrator', 'Administrator', 0, 0, 'Pending', %s, %s, %s, %s)
        on duplicate key update modified=NOW(6), secret_hash=values(secret_hash)""",
        (name, validated_url or '', validated_rec or '', validated_workers or 0, _hash(secret)))
    updates = {}
    if validated_url is not None:
        updates['signaling_url'] = validated_url
    if validated_rec is not None:
        updates['recording_url'] = validated_rec
    if validated_workers is not None:
        updates['max_workers'] = validated_workers
    if updates:
        frappe.db.set_value('Media Node', name, updates)
    return dict(node=name, secret=secret)


def authenticate(secret):
    """Without placement no Session belongs to a node, so only the fleet secret can be used."""
    if not nodes.placement_enabled():
        raise ControlError('node_placement_disabled')
    node = (frappe.db.get_value('Media Node', {'secret_hash': _hash(secret), 'status': ['!=', 'Retired']})
            if _SECRET.fullmatch(secret) else None)
    if not node:
        raise ControlError('invalid_node_credentials')
    return node


def _require_session(node, project, session):
    if not nodes.owned_sessions(node, [(project, session)]):
        raise ControlError('replacement_unavailable')


def _holder(project, session, generation):
    return frappe.db.get_value('Execution Assignment', digest([project, session, generation]), 'node_id')


def _require_generation(node, project, session, generation):
    """A generation belongs to the node that leased it, also after the Session has moved on."""
    owner = _holder(project, session, generation)
    if owner is None:
        _require_session(node, project, session)
    elif owner != node:
        raise ControlError('scope_mismatch')


def _heartbeat(node, b):
    if b.get('node') != node:
        raise ControlError('scope_mismatch')


def _health(node, b):
    if 'node' in b:
        _heartbeat(node, b)


def _lease(node, b):
    if b.get('node_id') != node:
        raise ControlError('scope_mismatch')
    _require_session(node, b.get('project'), b.get('session'))


def _retire(node, b):
    if _holder(b.get('project'), b.get('session'), b.get('generation')) not in (None, node):
        raise ControlError('scope_mismatch')


def _scoped_session(node, b):
    _require_session(node, b.get('project'), b.get('session'))


def _own_pool(node, b):
    """Caption audio is served on the node's loopback address, so only its own workers may claim its runs."""
    b['pool'] = 'node-' + _hash(node)[:32]


def _start_processing(node, b):
    _scoped_session(node, b)
    _own_pool(node, b)


def _granted(b):
    token = b.get('token')
    if not isinstance(token, str) or len(token) > 4096:
        raise ControlError('invalid_grant')
    grant = frappe.db.get_value('Grant', {'token_hash': _hash(token)}, ['project', 'session'], as_dict=True)
    if not grant:
        raise ControlError('invalid_grant')
    return grant


def _grant(node, b):
    previous = b.get('renew_connection')
    if previous is not None and (not isinstance(previous, str) or not previous):
        raise ControlError('invalid_request')
    grant = _granted(b)
    if b.get('project') is not None and grant.project != b.get('project'):
        raise ControlError('scope_mismatch')
    _require_session(node, grant.project, grant.session)


def _admit(node, b):
    grant = _granted(b)
    if b.get('project') is not None and grant.project != b.get('project'):
        raise ControlError('scope_mismatch')
    _require_generation(node, grant.project, grant.session, b.get('generation'))


def _connected(b):
    connection = b.get('connection')
    row = frappe.db.get_value('Connection Intent', connection, ['project', 'session', 'generation'], as_dict=True) if isinstance(connection, str) else None
    if not row:
        raise ControlError('scope_mismatch')
    return row


def _release(node, b):
    row = _connected(b)
    _require_generation(node, row.project, row.session, row.generation)


def _participant(node, b):
    row = _connected(b)
    _require_session(node, row.project, row.session)


def _polled(node, b):
    """Polls cover many Sessions at once, so drop those that have moved instead of refusing."""
    selected = b.get('sessions')
    if (not isinstance(selected, list) or len(selected) > 1024 or b.get('webhooks')
            or any(not isinstance(row, dict) or not isinstance(row.get('project'), str) or not isinstance(row.get('session'), str) for row in selected)):
        raise ControlError('invalid_request')
    owned = nodes.owned_sessions(node, [(row['project'], row['session']) for row in selected])
    b['sessions'] = [row for row in selected if (row['project'], row['session']) in owned]


def _receipt(node, b):
    identity = b.get('id')
    row = frappe.db.get_value('Outbox', identity, ['project', 'session_id', 'payload'], as_dict=True) if isinstance(identity, str) else None
    if not row:
        raise ControlError('scope_mismatch')
    if json.loads(row.payload).get('assignments'):
        _require_generation(node, row.project, row.session_id, b.get('generation'))
    else:
        _require_session(node, row.project, row.session_id)


_NODE_ALLOWED_LEGS = frozenset({'direct', 'turn', 'sfu_egress', 'duration', 'caption'})


def _usage(node, b):
    checkpoints = b.get('checkpoints')
    if not isinstance(checkpoints, list) or not 1 <= len(checkpoints) <= 128:
        raise ControlError('invalid_request')
    projects = set()
    connections = set()
    for row in checkpoints:
        if (not isinstance(row, dict) or not isinstance(row.get('project'), str) or not row['project']
                or not isinstance(row.get('connection'), str) or not row['connection']):
            raise ControlError('invalid_request')
        leg = row.get('leg_type')
        if leg is not None and (not isinstance(leg, str) or leg not in _NODE_ALLOWED_LEGS):
            raise ControlError('scope_mismatch')
        projects.add(row['project'])
        connections.add(row['connection'])
    if len(projects) != 1:
        raise ControlError('invalid_request')
    project = next(iter(projects))
    matched = frappe.db.sql("""select count(distinct i.name) from `tabConnection Intent` i join `tabExecution Assignment` a
            on a.project=i.project and a.session=i.session and a.generation=i.generation
            where i.name in %s and i.project=%s and a.node_id=%s""", (tuple(connections), project, node))[0][0]
    if matched != len(connections):
        raise ControlError('scope_mismatch')


def _transcription_start(node, b):
    _scoped_session(node, b)
    outputs = b.get('outputs')
    if isinstance(outputs, dict) and outputs.get('video') is True:
        row = frappe.db.get_value('Media Node', node, ['signaling_url', 'recording_url'], as_dict=True)
        allowed = {url for url in (row.signaling_url if row else '', row.recording_url if row else '') if url}
        extra = os.environ.get('FLOCK_ALLOWED_RECORDING_URLS', '')
        allowed.update(item.strip() for item in extra.split(',') if item.strip())
        target = b.get('recording_url')
        if not allowed or target not in allowed:
            raise ControlError('invalid_recording_gateway')
        nodes._signaling_url(target)
        if not isinstance(b.get('connection'), str) or not isinstance(b.get('generation'), str):
            raise ControlError('scope_mismatch')


def _capture_owner(node, b, *, require_binding=False):
    run_id, gateway = b.get('run'), b.get('gateway')
    if not isinstance(run_id, str) or not isinstance(gateway, str):
        raise ControlError('invalid_capture_request')
    rows = frappe.db.sql(
        "select project, session, gateway from jb_processing_run where id=%s and kind='source_capture'",
        (run_id,), as_dict=True,
    )
    if not rows or rows[0].gateway != gateway:
        raise ControlError('not_found')
    _require_session(node, rows[0].project, rows[0].session)
    if require_binding and not isinstance(b.get('binding'), dict):
        raise ControlError('scope_mismatch')


def _capture_append(node, b):
    _capture_owner(node, b, require_binding=True)


def _open(_node, _b):
    """Needs no check here: it reveals nothing, or its handler requires a secret of its own.

    That is the participant's grant for the lobby, where waiting takes no lease and the Session
    can move meanwhile, and the caller's unguessable gateway ID for processing."""


_CHECKS = {
    'health': _health,
    'node-heartbeat': _heartbeat,
    'datum-token': _heartbeat,
    'lease': _lease,
    'retire': _retire,
    'pending': _polled,
    'reconcile': _polled,
    'receipt': _receipt,
    'inspect-grant': _grant,
    'consume-grant': _grant,
    'admit': _admit,
    'release-connection': _release,
    'lobby-enter': _open,
    'lobby-leave': _open,
    'lobby-snapshot': _participant,
    'lobby-decide': _participant,
    'lobby-role': _participant,
    'lobby-moderate': _participant,
    'usage-checkpoints': _usage,
    'usage-retirement': _open,
    'processing-start': _start_processing,
    'processing-touch': _own_pool,
    'processing-verify': _own_pool,
    'processing-cancel': _own_pool,
    'processing-claim': _own_pool,
    'processing-heartbeat': _own_pool,
    'transcription-start': _transcription_start,
    'transcription-touch': _capture_owner,
    'transcription-append': _capture_append,
    'transcription-gap': _capture_owner,
    'transcription-audio-interrupted': _capture_owner,
    'transcription-stop': _capture_owner,
    'recording-attach': _open,
    'recording-verify': _open,
    'recording-status': _open,
}


def authorize(node, action, b):
    check = _CHECKS.get(action)
    if check is None:
        raise ControlError('node_action_denied')
    if not isinstance(b, dict):
        raise ControlError('invalid_request')
    check(node, b)


def confirm(node, action, b):
    """Repeat the check on the state the handler used, before its work is committed.

    A Session can move between the first check and the handler taking the Room lock."""
    if frappe.db.get_value('Media Node', node, 'status') == 'Retired':
        raise ControlError('invalid_node_credentials')
    check = _CHECKS[action]
    if check is _polled:
        pairs = {(row['project'], row['session']) for row in b['sessions']}
        if nodes.owned_sessions(node, list(pairs)) != pairs:
            raise ControlError('replacement_unavailable')
    else:
        check(node, b)
