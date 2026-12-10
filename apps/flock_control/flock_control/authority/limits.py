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


def needs_project_lock(project):
    row = frappe.db.get_value('Project', project, ['max_concurrent_connections', 'max_turn_allocations'], as_dict=True)
    return bool(row and (int(row.max_concurrent_connections or 0) > 0 or int(row.max_turn_allocations or 0) > 0))


def monthly_usage_ms(project, period=None):
    target_period = period or datetime.now(UTC).strftime('%Y-%m')
    rows = frappe.db.sql(
        """SELECT COALESCE(SUM(CAST(quantity AS DECIMAL(65, 0))), 0)
           FROM `tabUsage Ledger Entry`
           WHERE project=%s AND period=%s AND leg_type='duration' AND disposition='measured'""",
        (project, target_period),
    )
    return int(rows[0][0] or 0) if rows else 0


def emit_budget_alert(project, limits=None, *, period=None):
    policy = limits if limits is not None else get_limits(project)
    budget_minutes = policy['monthly_budget_minutes']
    if budget_minutes <= 0:
        return dict(used_ms=0, limit_ms=0, alerted=False, exceeded=False)
    target_period = period or datetime.now(UTC).strftime('%Y-%m')
    limit_ms = budget_minutes * 60_000
    alert_percent = policy['budget_alert_percent']
    alert_ms = (limit_ms * alert_percent) // 100
    used_ms = monthly_usage_ms(project, target_period)
    alerted = used_ms >= alert_ms
    exceeded = used_ms >= limit_ms
    if alerted:
        webhooks.emit(
            project,
            '__project__',
            'project_budget_alert',
            dict(
                period=target_period,
                used_ms=used_ms,
                used_minutes=used_ms // 60_000,
                limit_minutes=budget_minutes,
                alert_percent=alert_percent,
                percent_used=min(100, (used_ms * 100) // limit_ms),
                exceeded=exceeded,
            ),
            event_id=digest([project, target_period, 'project_budget_alert']),
            stream_key='budget',
        )
    return dict(used_ms=used_ms, limit_ms=limit_ms, alerted=alerted, exceeded=exceeded)


def check_join(project, session, subject, endpoint, *, turn_requested=True):
    policy = get_limits(project)
    now = datetime.now(UTC).replace(tzinfo=None)
    if policy['max_room_participants'] > 0:
        room_active = frappe.db.sql(
            """SELECT COUNT(*) FROM `tabConnection Intent`
               WHERE project=%s AND session=%s AND status IN ('intended', 'active') AND expires_at > %s
                 AND NOT (subject=%s AND endpoint=%s)""",
            (project, session, now, subject, endpoint),
        )[0][0]
        if int(room_active) >= policy['max_room_participants']:
            raise ControlError('project_room_limit')
    if policy['max_concurrent_connections'] > 0:
        project_active = frappe.db.sql(
            """SELECT COUNT(*) FROM `tabConnection Intent`
               WHERE project=%s AND status IN ('intended', 'active') AND expires_at > %s
                 AND NOT (session=%s AND subject=%s AND endpoint=%s)""",
            (project, now, session, subject, endpoint),
        )[0][0]
        if int(project_active) >= policy['max_concurrent_connections']:
            raise ControlError('project_connection_limit')
    if turn_requested and policy['max_turn_allocations'] > 0:
        turn_active = frappe.db.sql(
            """SELECT COUNT(*) FROM `tabConnection Intent`
               WHERE project=%s AND status IN ('intended', 'active') AND expires_at > %s AND turn_allocated=1
                 AND NOT (session=%s AND subject=%s AND endpoint=%s)""",
            (project, now, session, subject, endpoint),
        )[0][0]
        if int(turn_active) >= policy['max_turn_allocations']:
            raise ControlError('project_turn_limit')
    if policy['monthly_budget_minutes'] > 0:
        status = emit_budget_alert(project, policy)
        if status['exceeded']:
            raise ControlError('project_budget_exceeded')


def sweep_budget_alerts():
    rows = frappe.db.sql(
        """SELECT p.name
           FROM `tabProject` p
           JOIN `tabWebhook Subscription` w ON w.project = p.name
           WHERE p.status = 'active' AND w.url != '' AND COALESCE(p.monthly_budget_minutes, 0) > 0
           ORDER BY p.name LIMIT 100""",
        as_dict=True,
    )
    for row in rows:
        emit_budget_alert(row.name)
