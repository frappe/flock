"""Per-project admission limits and monthly usage budget enforcement."""
import os
import re
from contextlib import suppress
from datetime import datetime, timedelta, UTC
import frappe
from redis.exceptions import RedisError
from .operations import ControlError, digest
from . import webhooks

LIMIT_FIELDS = (
    'max_room_participants',
    'max_concurrent_connections',
    'max_turn_allocations',
    'max_concurrent_recordings',
    'monthly_budget_minutes',
    'monthly_speech_minutes',
    'budget_alert_percent',
)
DEFAULT_BUDGET_ALERT_PERCENT = 80
MAX_LIMIT_VALUE = 1_000_000_000
UNLIMITED = -1
SWEEP_BATCH_SIZE = 100
SPEECH_SAMPLES_PER_MINUTE = 24_000 * 60
SPEECH_RECHECK_S = 30
_sweep_cursor = ''


def _normalize(row=None):
    row = row or {}
    alert = int(row.get('budget_alert_percent') or 0)
    return {
        **{k: int(row.get(k) or 0) for k in LIMIT_FIELDS[:-1]},
        'budget_alert_percent': alert if 1 <= alert <= 100 else DEFAULT_BUDGET_ALERT_PERCENT,
    }


def get_limits(project):
    return _normalize(frappe.db.get_value('Project', project, list(LIMIT_FIELDS), as_dict=True))


def validate_limits(values):
    if not isinstance(values, dict) or not values or set(values) - set(LIMIT_FIELDS):
        raise ControlError('invalid_request')
    for key, value in values.items():
        low, high = {'budget_alert_percent': (1, 100), 'monthly_speech_minutes': (UNLIMITED, MAX_LIMIT_VALUE)}.get(key, (0, MAX_LIMIT_VALUE))
        if type(value) is not int or not low <= value <= high:
            raise ControlError('invalid_request')
    return dict(values)


def requires_project_lock(policy):
    return policy['max_concurrent_connections'] > 0 or policy['max_turn_allocations'] > 0


def monthly_usage_ms(project, period=None):
    rows = frappe.db.sql(
        """SELECT COALESCE(SUM(CAST(quantity AS DECIMAL(65, 0))), 0)
           FROM `tabUsage Ledger Entry`
           WHERE project=%s AND period=%s AND leg_type='duration' AND disposition='measured'""",
        (project, period or datetime.now(UTC).strftime('%Y-%m')),
    )
    return int(rows[0][0] or 0) if rows else 0


def speech_exhausted(project):
    default = re.fullmatch(r'\s*(\d+)\s*(?:#.*)?', os.environ.get('FLOCK_PROJECT_SPEECH_MINUTES', ''))
    limit = get_limits(project)['monthly_speech_minutes'] or int(default[1] if default else 0)
    if limit <= 0:
        return False
    used = frappe.db.sql(
        """SELECT COALESCE(SUM(CAST(quantity AS DECIMAL(65, 0))), 0)
           FROM `tabUsage Ledger Entry`
           WHERE project=%s AND period=%s AND leg_type IN ('caption', 'transcription') AND disposition='measured'""",
        (project, datetime.now(UTC).strftime('%Y-%m')),
    )[0][0]
    return int(used) >= limit * SPEECH_SAMPLES_PER_MINUTE


def speech_exhausted_recently(project):
    """Caption runs poll twice a second, so all control processes share one answer for a while."""
    key = 'speech_exhausted:' + project
    exhausted = None
    with suppress(RedisError):
        exhausted = frappe.cache.get_value(key, expires=True, use_local_cache=False)
    if exhausted is None:
        exhausted = speech_exhausted(project)
        with suppress(RedisError):
            frappe.cache.set_value(key, exhausted, expires_in_sec=SPEECH_RECHECK_S)
    return exhausted


def budget_status(project, policy=None, *, period=None):
    limits = policy if policy is not None else get_limits(project)
    budget_minutes = limits['monthly_budget_minutes']
    target_period = period or datetime.now(UTC).strftime('%Y-%m')
    alert_percent = limits['budget_alert_percent']
    if budget_minutes <= 0:
        return dict(period=target_period, used_ms=0, limit_ms=0, limit_minutes=0,
                    alert_percent=alert_percent, percent_used=0, alerted=False, exceeded=False)
    limit_ms = budget_minutes * 60_000
    used_ms = monthly_usage_ms(project, target_period)
    return dict(
        period=target_period, used_ms=used_ms, limit_ms=limit_ms, limit_minutes=budget_minutes,
        alert_percent=alert_percent, percent_used=(used_ms * 100) // limit_ms,
        alerted=used_ms >= (limit_ms * alert_percent) // 100, exceeded=used_ms >= limit_ms,
    )


def _alert_event_id(project, period, milestone, alert_percent=None):
    parts = [project, period, 'project_budget_alert', milestone]
    if milestone == 'threshold':
        parts.append(alert_percent)
    return digest(parts)


def _emit_milestone(project, status, milestone):
    event_id = _alert_event_id(project, status['period'], milestone, status['alert_percent'] if milestone == 'threshold' else None)
    if frappe.db.exists('Webhook Event', event_id):
        return False
    webhooks.emit(
        project, '__project__', 'project_budget_alert',
        dict(period=status['period'], milestone=milestone, used_ms=status['used_ms'],
             used_minutes=status['used_ms'] // 60_000, limit_minutes=status['limit_minutes'],
             alert_percent=status['alert_percent'], percent_used=status['percent_used'],
             exceeded=milestone == 'exceeded'),
        event_id=event_id, stream_key='budget',
    )
    return True


def emit_budget_alert(project, policy=None, *, period=None, include_exceeded=True):
    status = budget_status(project, policy, period=period)
    if status['alerted'] and status['alert_percent'] < 100:
        _emit_milestone(project, status, 'threshold')
    if include_exceeded and status['exceeded']:
        _emit_milestone(project, status, 'exceeded')
    return status


def _count_active(where, params):
    return int(frappe.db.sql(f"SELECT COUNT(*) FROM `tabConnection Intent` WHERE status IN ('intended','active') AND expires_at > %s AND {where}", params)[0][0])


def check_join(project, session, subject, endpoint, *, turn_requested=True, policy=None):
    limits = policy if policy is not None else get_limits(project)
    now = datetime.now(UTC).replace(tzinfo=None)
    if limits['max_room_participants'] > 0 and _count_active(
        'project=%s AND session=%s', (now, project, session)
    ) >= limits['max_room_participants']:
        raise ControlError('project_room_limit')
    if limits['max_concurrent_connections'] > 0 and _count_active(
        'project=%s', (now, project)
    ) >= limits['max_concurrent_connections']:
        raise ControlError('project_connection_limit')
    if turn_requested and limits['max_turn_allocations'] > 0 and _count_active(
        'project=%s AND turn_allocated=1', (now, project)
    ) >= limits['max_turn_allocations']:
        raise ControlError('project_turn_limit')
    if limits['monthly_budget_minutes'] > 0:
        status = budget_status(project, limits)
        if status['exceeded']:
            site_now = frappe.utils.now_datetime()
            row = frappe.db.sql(
                "SELECT COUNT(*), MAX(modified) FROM `tabConnection Intent` WHERE project=%s AND session=%s AND subject=%s AND endpoint=%s AND status='released' AND modified > %s",
                (project, session, subject, endpoint, site_now - timedelta(hours=1)),
            )[0]
            active = frappe.db.sql(
                "SELECT 1 FROM `tabConnection Intent` WHERE project=%s AND session=%s AND subject=%s AND endpoint=%s AND status IN ('intended','active') AND expires_at > %s LIMIT 1",
                (project, session, subject, endpoint, now),
            )
            if not (0 < int(row[0] or 0) <= 3 and row[1] and row[1] > site_now - timedelta(minutes=2) and not active):
                raise ControlError('project_budget_exceeded')
        elif status['alerted'] and status['alert_percent'] < 100:
            _emit_milestone(project, status, 'threshold')


def sweep_budget_alerts():
    global _sweep_cursor
    def fetch(after):
        return frappe.db.sql(
            """SELECT p.name, p.monthly_budget_minutes, p.budget_alert_percent
               FROM `tabProject` p JOIN `tabWebhook Subscription` w ON w.project = p.name
               WHERE p.status = 'active' AND w.url != '' AND COALESCE(p.monthly_budget_minutes, 0) > 0 AND p.name > %s
               ORDER BY p.name LIMIT %s""",
            (after, SWEEP_BATCH_SIZE), as_dict=True,
        )
    rows = fetch(_sweep_cursor)
    if not rows and _sweep_cursor:
        _sweep_cursor = ''
        rows = fetch('')
    if rows:
        _sweep_cursor = rows[-1].name if len(rows) == SWEEP_BATCH_SIZE else ''
    period = datetime.now(UTC).strftime('%Y-%m')
    for row in rows:
        if not frappe.db.exists('Webhook Event', _alert_event_id(row.name, period, 'exceeded')):
            emit_budget_alert(row.name, _normalize(row), period=period, include_exceeded=True)
