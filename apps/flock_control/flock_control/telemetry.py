"""Sends Control's metrics and errors to its region's Datum, and gets Datum tokens for Flock's machines (ADR 0066)."""
import json
import os
import sys
import time
import traceback
from collections import Counter
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import frappe
import requests
from redis.exceptions import RedisError
from frappe.utils import get_system_timezone, now_datetime

from flock_control.authority import nodes
from flock_control.authority.operations import ControlError

CONTROL = 'control'
SETTINGS = ('FLOCK_DATUM_URL', 'FLOCK_DATUM_REGION', 'FLOCK_CENTRAL_URL', 'FLOCK_CENTRAL_TOKEN')
TOKEN_ROUTE = '/api/method/central.api.flock.datum_token'
RENEW_AHEAD = 2 * 86400
TIMEOUT = 10
CURSOR = 'flock:telemetry:error_log_cursor'
MAXIMUM_LINES = 1000
ERROR_INTERVAL = 60
OUTCOMES = {
    'flock_recordings_finished_last_hour': ('recording', ('complete', 'partial', 'failed')),
    'flock_transcripts_finished_last_hour': ('batch_transcription', ('complete', 'partial', 'failed', 'no_audio')),
}
_recorded = {}


def _setting(name):
    value = (frappe.conf.get('flock') or {}).get(name) or os.environ.get(name)
    if not value and (path := os.environ.get(f'{name}_FILE')):
        with suppress(FileNotFoundError):
            value = Path(path).read_text()
    return str(value or '').strip()


def enabled():
    return bool(_setting('FLOCK_DATUM_URL'))


def _settings():
    values = {name: _setting(name) for name in SETTINGS}
    if missing := [name for name, value in values.items() if not value]:
        raise ValueError(f'Telemetry needs {", ".join(missing)}')
    for name in ('FLOCK_DATUM_URL', 'FLOCK_CENTRAL_URL'):
        url = urlsplit(values[name])
        if url.scheme != 'https' and url.hostname not in ('127.0.0.1', '::1', 'localhost'):
            raise ValueError(f'{name} must use https')
        values[name] = values[name].rstrip('/')
    return frappe._dict(values)


def _token_key(settings, machine):
    return f'flock:datum_token:{settings.FLOCK_DATUM_REGION}:{machine}'


def _token(settings, machine):
    """The machine's Datum token and when it expires. Central cannot revoke one, so it is only kept in Redis."""
    key = _token_key(settings, machine)
    if saved := frappe.cache.get_value(key, expires=True):
        return saved
    try:
        with frappe.cache.lock(frappe.cache.make_key(key + ':refresh'), timeout=3 * TIMEOUT, blocking_timeout=TIMEOUT):
            return frappe.cache.get_value(key, expires=True) or _fetch_token(settings, machine, key)
    except RedisError as error:
        raise requests.RequestException('Datum token refresh unavailable') from error


def _fetch_token(settings, machine, key):
    response = requests.get(
        settings.FLOCK_CENTRAL_URL + TOKEN_ROUTE,
        params=dict(region=settings.FLOCK_DATUM_REGION, resource_id=f'flock:{machine}'),
        headers={'X-Flock-Token': settings.FLOCK_CENTRAL_TOKEN}, timeout=TIMEOUT, allow_redirects=False)
    if response.status_code != 200:
        raise requests.HTTPError(f'Central refused a Datum token for {machine}: {response.status_code}')
    answer = response.json()['message']
    lifetime = int(answer['expires_in'])
    saved = dict(token=answer['token'], expires_at=int(time.time()) + lifetime)
    if lifetime > RENEW_AHEAD:
        frappe.cache.set_value(key, saved, expires_in_sec=lifetime - RENEW_AHEAD)
    return saved


def node_token(b):
    """What a Media Node needs to send its own metrics and logs. It asks again before `expires_at`."""
    node = nodes.node_name(b.get('node'))
    if node.lower() == CONTROL:
        raise ControlError('invalid_request')
    return _machine_token(node)


def tern_token(b):
    """The same for a Tern Node. Its resource ID has its own namespace, so it cannot match a Media Node's name."""
    return _machine_token(f'tern:{nodes.node_name(b.get("node"))}')


def control_token():
    """The same for the Datum agent on Control's own host. Only `flockctl` calls it."""
    try:
        return _machine_token(CONTROL)
    except ControlError as error:
        return dict(code=error.code)


def _machine_token(machine):
    if not enabled():
        raise ControlError('telemetry_disabled')
    settings = _settings()
    try:
        return dict(url=settings.FLOCK_DATUM_URL, **_token(settings, machine))
    except requests.RequestException as error:
        print(f'Flock telemetry: {type(error).__name__}: no token for {machine}', file=sys.stderr, flush=True)
        raise ControlError('telemetry_unavailable') from None


def _send(settings, path, payload):
    response = requests.post(
        settings.FLOCK_DATUM_URL + path, json=payload, timeout=TIMEOUT, allow_redirects=False,
        headers={'Authorization': f'Bearer {_token(settings, CONTROL)["token"]}'})
    if response.status_code == 401:
        frappe.cache.delete_value(_token_key(settings, CONTROL))
    if not response.ok or response.is_redirect:
        raise requests.HTTPError(f'Datum refused {path}: {response.status_code}')


def collect(backup_at=None):
    at = datetime.now(UTC)
    samples = []

    def add(metric, value, **labels):
        samples.append(dict(metric=metric, value=float(value), ts=at.isoformat(), labels=labels))

    for metric, (kind, outcomes) in OUTCOMES.items():
        counts = dict(frappe.db.sql("""select if(r.kind='batch_transcription' and r.state='failed' and a.state='complete', 'no_audio', r.state),
                count(*) from jb_processing_run r left join jb_processing_attempt a on a.id=r.attempt
            where r.kind=%s and r.state in ('complete','partial','failed') and r.retry_at>%s group by 1""",
            (kind, int((at.timestamp() - 3600) * 1000))))
        for outcome in outcomes:
            add(metric, counts.get(outcome, 0), outcome=outcome)
    alive_since = at.replace(tzinfo=None) - nodes.HEARTBEAT_TIMEOUT
    for node in frappe.get_all('Media Node', filters=dict(status=['in', ('Active', 'Draining')]),
                               fields=['name', 'status', 'heartbeat_at'], order_by='name', limit_page_length=0):
        add('flock_node_up', bool(node.heartbeat_at and node.heartbeat_at > alive_since),
            node=node.name, status=node.status.lower())
    failed = frappe.get_all('Scheduled Job Log', pluck='scheduled_job_type', limit_page_length=0,
                            filters=dict(status='Failed', creation=['>', now_datetime() - timedelta(hours=1)]))
    for job, count in Counter(failed).items():
        add('flock_scheduled_jobs_failed_last_hour', count, job=job)
    if backup_at is not None:
        add('flock_backup_age_seconds', max(at.timestamp() - backup_at, 0))
    return samples


def _log_line(row):
    created = row.creation.replace(tzinfo=ZoneInfo(get_system_timezone())).astimezone(UTC)
    return dict(ts=created.isoformat(), product='flock', service='flock-control', level='error', source='error_log',
                message=row.method or 'Error', attributes=dict(error_log=str(row.name)))


def _send_errors(settings):
    """The cursor is stored before the first push and moves only once Datum has the lines."""
    cursor = frappe.cache.get_value(CURSOR)
    if not cursor:
        cursor = (now_datetime() - timedelta(minutes=5)).isoformat(' ', 'microseconds')
        frappe.cache.set_value(CURSOR, cursor)
    rows = frappe.get_all('Error Log', filters=dict(creation=['>', cursor]), fields=['name', 'creation', 'method'],
                          order_by='creation asc', limit_page_length=MAXIMUM_LINES)
    if rows:
        _send(settings, '/v1/logs/ingest', dict(lines=[_log_line(row) for row in rows]))
        frappe.cache.set_value(CURSOR, rows[-1].creation.isoformat(' ', 'microseconds'))


def publish(backup_at=None):
    """Runs every minute, and does nothing unless telemetry is set up. A failed push is a gap, not an Error Log."""
    if not enabled():
        return
    settings = _settings()
    try:
        _publish(settings, backup_at)
    except RedisError as error:
        print(json.dumps(dict(event='telemetry_push_failed', error=type(error).__name__)), flush=True)


def _publish(settings, backup_at):
    lock = frappe.cache.lock(frappe.cache.make_key('flock:telemetry:publish'), timeout=90)
    if not lock.acquire(blocking=False):
        return
    try:
        for send in (lambda: _send(settings, '/v1/ingest', dict(samples=collect(backup_at))), lambda: _send_errors(settings)):
            try:
                send()
            except requests.RequestException as error:
                print(json.dumps(dict(event='telemetry_push_failed', error=type(error).__name__, message=str(error)[:200])), flush=True)
    finally:
        lock.release()


def record_error(error):
    """Keep an API failure in the Error Log so it reaches Datum, at most once a minute for each place in the code.

    Only its type and place are kept, because its message can hold a grant or what people said."""
    with suppress(Exception):
        frames = traceback.extract_tb(error.__traceback__)
        frame = next((frame for frame in reversed(frames) if 'flock_control' in frame.filename), frames[-1])
        title = f'{type(error).__name__} in {Path(frame.filename).name}:{frame.lineno}'
        now = time.monotonic()
        if not enabled() or now - _recorded.get(title, -ERROR_INTERVAL) < ERROR_INTERVAL:
            return
        _recorded[title] = now
        frappe.log_error(title, f'{title} ({frame.name})')
