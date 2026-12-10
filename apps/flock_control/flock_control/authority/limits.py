"""Per-project admission limits and monthly usage budget enforcement."""
from datetime import datetime, UTC
import frappe
from .operations import ControlError, digest
from . import webhooks

LIMIT_FIELDS = (
    'max_room_participants',
    'max_concurrent_connections',
    'max_turn_allocations',
    'max_concurrent_recordings',
    'monthly_budget_minutes',
    'budget_alert_percent',
)
DEFAULT_BUDGET_ALERT_PERCENT = 80
MAX_LIMIT_VALUE = 1_000_000_000
SWEEP_BATCH_SIZE = 100
_sweep_cursor = ''


def get_limits(project):
    row = frappe.db.get_value('Project', project, list(LIMIT_FIELDS), as_dict=True)
    if not row:
        return dict(
            max_room_participants=0,
            max_concurrent_connections=0,
            max_turn_allocations=0,
            max_concurrent_recordings=0,
            monthly_budget_minutes=0,
            budget_alert_percent=DEFAULT_BUDGET_ALERT_PERCENT,
        )
    alert_percent = int(row.get('budget_alert_percent') or 0)
    return dict(
        max_room_participants=int(row.get('max_room_participants') or 0),
        max_concurrent_connections=int(row.get('max_concurrent_connections') or 0),
        max_turn_allocations=int(row.get('max_turn_allocations') or 0),
        max_concurrent_recordings=int(row.get('max_concurrent_recordings') or 0),
        monthly_budget_minutes=int(row.get('monthly_budget_minutes') or 0),
        budget_alert_percent=alert_percent if 1 <= alert_percent <= 100 else DEFAULT_BUDGET_ALERT_PERCENT,
    )


def validate_limits(values):
    if not isinstance(values, dict) or not values or set(values) - set(LIMIT_FIELDS):
        raise ControlError('invalid_request')
    cleaned = {}
    for key, value in values.items():
        if type(value) is not int:
            raise ControlError('invalid_request')
        if key == 'budget_alert_percent':
            if not 1 <= value <= 100:
                raise ControlError('invalid_request')
        elif not 0 <= value <= MAX_LIMIT_VALUE:
            raise ControlError('invalid_request')
        cleaned[key] = value
    return cleaned


def requires_project_lock(policy):
    return policy['max_concurrent_connections'] > 0 or policy['max_turn_allocations'] > 0


def monthly_usage_ms(project, period=None):
    target_period = period or datetime.now(UTC).strftime('%Y-%m')
    rows = frappe.db.sql(
        """SELECT COALESCE(SUM(CAST(quantity AS DECIMAL(65, 0))), 0)
           FROM `tabUsage Ledger Entry`
           WHERE project=%s AND period=%s AND leg_type='duration' AND disposition='measured'""",
        (project, target_period),
    )
    return int(rows[0][0] or 0) if rows else 0


def budget_status(project, policy=None, *, period=None):
    limits = policy if policy is not None else get_limits(project)
    budget_minutes = limits['monthly_budget_minutes']
    target_period = period or datetime.now(UTC).strftime('%Y-%m')
    if budget_minutes <= 0:
        return dict(
            period=target_period,
            used_ms=0,
            limit_ms=0,
            limit_minutes=0,
            alert_percent=limits['budget_alert_percent'],
            percent_used=0,
            alerted=False,
            exceeded=False,
        )
    limit_ms = budget_minutes * 60_000
    alert_percent = limits['budget_alert_percent']
    alert_ms = (limit_ms * alert_percent) // 100
    used_ms = monthly_usage_ms(project, target_period)
    return dict(
        period=target_period,
        used_ms=used_ms,
        limit_ms=limit_ms,
        limit_minutes=budget_minutes,
        alert_percent=alert_percent,
        percent_used=(used_ms * 100) // limit_ms,
        alerted=used_ms >= alert_ms,
        exceeded=used_ms >= limit_ms,
    )


def _alert_event_id(project, period, milestone, alert_percent=None):
    if milestone == 'threshold':
        return digest([project, period, 'project_budget_alert', 'threshold', alert_percent])
    return digest([project, period, 'project_budget_alert', 'exceeded'])


def _emit_milestone(project, status, milestone):
    event_id = _alert_event_id(
        project,
        status['period'],
        milestone,
        status['alert_percent'] if milestone == 'threshold' else None,
    )
    if frappe.db.exists('Webhook Event', event_id):
        return False
    webhooks.emit(
        project,
        '__project__',
        'project_budget_alert',
        dict(
            period=status['period'],
            milestone=milestone,
            used_ms=status['used_ms'],
            used_minutes=status['used_ms'] // 60_000,
            limit_minutes=status['limit_minutes'],
            alert_percent=status['alert_percent'],
            percent_used=status['percent_used'],
            exceeded=milestone == 'exceeded',
        ),
        event_id=event_id,
        stream_key='budget',
    )
    return True


def emit_budget_alert(project, policy=None, *, period=None, include_exceeded=True):
    status = budget_status(project, policy, period=period)
    if status['alerted'] and status['alert_percent'] < 100:
        _emit_milestone(project, status, 'threshold')
    if include_exceeded and status['exceeded']:
        _emit_milestone(project, status, 'exceeded')
    return status


def _is_existing_session_participant(project, session, subject, endpoint):
    rows = frappe.db.sql(
        """SELECT 1 FROM `tabConnection Intent`
           WHERE project=%s AND session=%s AND subject=%s AND endpoint=%s
             AND status IN ('intended', 'active', 'released')
           LIMIT 1""",
        (project, session, subject, endpoint),
    )
    return bool(rows)


def check_join(project, session, subject, endpoint, *, turn_requested=True, policy=None):
    limits = policy if policy is not None else get_limits(project)
    if _is_existing_session_participant(project, session, subject, endpoint):
        return
    now = datetime.now(UTC).replace(tzinfo=None)
    if limits['max_room_participants'] > 0:
        room_active = frappe.db.sql(
            """SELECT COUNT(*) FROM `tabConnection Intent`
               WHERE project=%s AND session=%s AND status IN ('intended', 'active') AND expires_at > %s
                 AND NOT (subject=%s AND endpoint=%s)""",
            (project, session, now, subject, endpoint),
        )[0][0]
        if int(room_active) >= limits['max_room_participants']:
            raise ControlError('project_room_limit')
    if limits['max_concurrent_connections'] > 0:
        project_active = frappe.db.sql(
            """SELECT COUNT(*) FROM `tabConnection Intent`
               WHERE project=%s AND status IN ('intended', 'active') AND expires_at > %s
                 AND NOT (session=%s AND subject=%s AND endpoint=%s)""",
            (project, now, session, subject, endpoint),
        )[0][0]
        if int(project_active) >= limits['max_concurrent_connections']:
            raise ControlError('project_connection_limit')
    if turn_requested and limits['max_turn_allocations'] > 0:
        turn_active = frappe.db.sql(
            """SELECT COUNT(*) FROM `tabConnection Intent`
               WHERE project=%s AND status IN ('intended', 'active') AND expires_at > %s AND turn_allocated=1
                 AND NOT (session=%s AND subject=%s AND endpoint=%s)""",
            (project, now, session, subject, endpoint),
        )[0][0]
        if int(turn_active) >= limits['max_turn_allocations']:
            raise ControlError('project_turn_limit')
    if limits['monthly_budget_minutes'] > 0:
        status = budget_status(project, limits)
        if status['exceeded']:
            raise ControlError('project_budget_exceeded')
        if status['alerted'] and status['alert_percent'] < 100:
            _emit_milestone(project, status, 'threshold')


def sweep_budget_alerts():
    global _sweep_cursor
    rows = frappe.db.sql(
        """SELECT p.name, p.monthly_budget_minutes, p.budget_alert_percent
           FROM `tabProject` p
           JOIN `tabWebhook Subscription` w ON w.project = p.name
           WHERE p.status = 'active' AND w.url != '' AND COALESCE(p.monthly_budget_minutes, 0) > 0
             AND p.name > %s
           ORDER BY p.name LIMIT %s""",
        (_sweep_cursor, SWEEP_BATCH_SIZE),
        as_dict=True,
    )
    if not rows and _sweep_cursor:
        _sweep_cursor = ''
        rows = frappe.db.sql(
            """SELECT p.name, p.monthly_budget_minutes, p.budget_alert_percent
               FROM `tabProject` p
               JOIN `tabWebhook Subscription` w ON w.project = p.name
               WHERE p.status = 'active' AND w.url != '' AND COALESCE(p.monthly_budget_minutes, 0) > 0
               ORDER BY p.name LIMIT %s""",
            (SWEEP_BATCH_SIZE,),
            as_dict=True,
        )
    if rows:
        _sweep_cursor = rows[-1].name if len(rows) == SWEEP_BATCH_SIZE else ''
    period = datetime.now(UTC).strftime('%Y-%m')
    for row in rows:
        exceeded_id = _alert_event_id(row.name, period, 'exceeded')
        if frappe.db.exists('Webhook Event', exceeded_id):
            continue
        alert_percent = int(row.budget_alert_percent or 0)
        policy = dict(
            max_room_participants=0,
            max_concurrent_connections=0,
            max_turn_allocations=0,
            max_concurrent_recordings=0,
            monthly_budget_minutes=int(row.monthly_budget_minutes or 0),
            budget_alert_percent=alert_percent if 1 <= alert_percent <= 100 else DEFAULT_BUDGET_ALERT_PERCENT,
        )
        emit_budget_alert(row.name, policy, period=period, include_exceeded=True)
