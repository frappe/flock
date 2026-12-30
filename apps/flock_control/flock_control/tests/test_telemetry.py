"""What Flock sends to Datum: Control's metrics and errors, and a token for each Media Node."""
import io
import json
import os
import time
from collections import defaultdict
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

import frappe
import pytest
from frappe.utils import now_datetime

from flock_control import api, pilot, telemetry
from flock_control.authority import node_access, nodes
from flock_control.authority.operations import ControlError


def keyed(samples):
    return {(row['metric'], *row['labels'].values()): row['value'] for row in samples}


class Services:
    """Central and Datum in one server. `answers` overrides the status of a path."""

    def __init__(self):
        self.answers, self.seen = {}, defaultdict(list)
        services = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                services.seen['token'].append((self.path, self.headers['X-Flock-Token']))
                count = len(services.seen['token'])
                self.reply('token', dict(message=dict(token=f'jwt-{count}', expires_in=7 * 86400)))

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['content-length'])))
                services.seen[self.path].append((self.headers['Authorization'], body))
                self.reply(self.path, {})

            def reply(self, path, body):
                content = json.dumps(body).encode()
                self.send_response(services.answers.get(path, 200))
                self.send_header('Content-Length', str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_args):
                pass

        self.server = HTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self.server.server_port}'
        Thread(target=self.server.serve_forever, daemon=True).start()


@pytest.fixture
def services(session, monkeypatch):
    services = Services()
    services.region = 'region-' + session['project']
    monkeypatch.setitem(frappe.local.conf, 'flock', dict(
        FLOCK_DATUM_URL=services.url, FLOCK_DATUM_REGION=services.region, FLOCK_CENTRAL_URL=services.url + '/', FLOCK_CENTRAL_TOKEN='shared'))
    monkeypatch.setattr(telemetry, '_recorded', {})
    frappe.cache.delete_value(telemetry.CURSOR)
    yield services
    frappe.cache.delete_value(telemetry.CURSOR)
    services.server.shutdown()
    services.server.server_close()


def finish(session, name, kind, state, *, attempt='failed', age=0):
    now = int(time.time() * 1000)
    run = name.ljust(32, '0')
    frappe.db.sql("""insert into jb_processing_run
        (id,kind,project,session,pool,gateway,configuration,output_refs,state,owner_until,retry_at,attempt)
        values (%s,%s,%s,%s,'test','test','{}','{}',%s,0,%s,%s)""",
        (run, kind, session['project'], session['session'], state, now - age, run))
    frappe.db.sql("""insert into jb_processing_attempt (id,run,ordinal,state,credential_hash,lease_until)
        values (%s,%s,1,%s,'',0)""", (run, run, attempt))


def fail_job(job, *, age=0):
    log = frappe.new_doc('Scheduled Job Log', status='Failed', scheduled_job_type=job)
    log.name = frappe.generate_hash()
    log.creation = log.modified = now_datetime() - timedelta(minutes=age)
    log.db_insert()


def call_api(action, body):
    content, answer = json.dumps(body).encode(), {}
    secret = (Path(os.environ['FLOCK_DATA_DIR']) / 'fleet-secret').read_text().strip()
    result = api.application({
        'PATH_INFO': f'/internal/v1/{action}', 'REQUEST_METHOD': 'POST', 'HTTP_AUTHORIZATION': f'Bearer {secret}',
        'HTTP_X_FLOCK_PROTOCOL': '1', 'CONTENT_LENGTH': str(len(content)), 'wsgi.input': io.BytesIO(content),
    }, lambda status, _headers: answer.update(status=status))
    return answer['status'][:3], json.loads(b''.join(result))['code']


def test_nothing_is_sent_until_telemetry_is_set_up(services, monkeypatch):
    monkeypatch.setitem(frappe.local.conf, 'flock', {})
    telemetry.publish()
    with pytest.raises(ControlError, match='telemetry_disabled'):
        telemetry.node_token(dict(node='media-1'))
    assert not services.seen


def test_an_incomplete_or_plain_http_setup_is_refused(services, monkeypatch):
    monkeypatch.delitem(frappe.local.conf['flock'], 'FLOCK_CENTRAL_TOKEN')
    with pytest.raises(ValueError, match='FLOCK_CENTRAL_TOKEN'):
        telemetry.publish()
    monkeypatch.setitem(frappe.local.conf['flock'], 'FLOCK_CENTRAL_TOKEN', 'shared')
    monkeypatch.setitem(frappe.local.conf['flock'], 'FLOCK_DATUM_URL', 'http://datum.example.com')
    with pytest.raises(ValueError, match='https'):
        telemetry.publish()


def test_the_token_for_central_can_come_from_a_file(services, monkeypatch, tmp_path):
    (tmp_path / 'central-token').write_text('from-file\n')
    monkeypatch.delitem(frappe.local.conf['flock'], 'FLOCK_CENTRAL_TOKEN')
    monkeypatch.setenv('FLOCK_CENTRAL_TOKEN_FILE', str(tmp_path / 'central-token'))
    telemetry.publish()
    assert services.seen['token'][0][1] == 'from-file'


def test_control_reports_nodes_and_finished_work(services, session):
    before = keyed(telemetry.collect())
    finish(session, 'a1', 'recording', 'failed')
    finish(session, 'a2', 'recording', 'failed', age=2 * 3600 * 1000)
    finish(session, 'a3', 'batch_transcription', 'failed')
    finish(session, 'a4', 'batch_transcription', 'failed', attempt='complete')
    fail_job('nightly')
    fail_job('nightly', age=61)
    for node in ('up', 'quiet', 'retired'):
        nodes.heartbeat(dict(node=node, signaling_url=f'wss://{node}.example.com/signal', participants=0, workers=2))
    frappe.db.set_value('Media Node', 'quiet', dict(status='Draining', heartbeat_at='2026-01-01'))
    nodes.set_status('retired', 'Retired')
    telemetry.publish(backup_at=time.time() - 7200)
    after = keyed(services.seen['/v1/ingest'][-1][1]['samples'])

    def added(*key):
        return after[key] - before.get(key, 0)

    assert added('flock_recordings_finished_last_hour', 'failed') == 1
    assert added('flock_transcripts_finished_last_hour', 'failed') == 1
    assert added('flock_transcripts_finished_last_hour', 'no_audio') == 1
    assert after['flock_scheduled_jobs_failed_last_hour', 'nightly'] == 1
    assert (after['flock_node_up', 'up', 'active'], after['flock_node_up', 'quiet', 'draining']) == (1, 0)
    assert not any('retired' in key for key in after)
    assert 7200 <= after['flock_backup_age_seconds',] < 7300
    path, secret = services.seen['token'][0]
    assert path == f'{telemetry.TOKEN_ROUTE}?region={services.region}&resource_id=flock%3Acontrol' and secret == 'shared'
    assert services.seen['/v1/ingest'][0][0] == 'Bearer jwt-1'


def test_a_token_is_reused_until_datum_refuses_it(services, capsys):
    telemetry.publish()
    telemetry.publish()
    assert len(services.seen['token']) == 1
    services.answers['/v1/ingest'] = 401
    telemetry.publish()
    assert 'telemetry_push_failed' in capsys.readouterr().out
    services.answers.clear()
    telemetry.publish()
    assert services.seen['/v1/ingest'][-1][0] == 'Bearer jwt-2'


def test_api_failures_reach_datum_once_without_their_message(services):
    telemetry._send_errors(telemetry._settings())
    services.seen.clear()
    for _ in range(2):
        try:
            raise KeyError('what somebody said')
        except KeyError as error:
            telemetry.record_error(error)
    services.answers['/v1/logs/ingest'] = 503
    telemetry.publish()
    services.answers.clear()
    telemetry.publish()
    telemetry.publish()
    refused, sent = services.seen['/v1/logs/ingest']
    assert refused[1] == sent[1]
    [line] = [line for line in sent[1]['lines'] if 'KeyError' in line['message']]
    assert line['message'].startswith('KeyError in test_telemetry.py:')
    assert (line['level'], line['source'], line['product']) == ('error', 'error_log', 'flock')
    assert 'somebody' not in json.dumps(sent[1]) + frappe.get_doc('Error Log', line['attributes']['error_log']).error


def test_an_error_log_on_a_whole_second_is_sent_once(services):
    telemetry._send_errors(telemetry._settings())
    services.seen.clear()
    log = frappe.new_doc('Error Log', method='whole second')
    log.creation = log.modified = f'{now_datetime() + timedelta(seconds=1):%Y-%m-%d %H:%M:%S}.000000'
    log.db_insert()
    time.sleep(1)
    telemetry.publish()
    telemetry.publish()
    assert len(services.seen['/v1/logs/ingest']) == 1


def test_the_api_keeps_its_failures_and_answers_when_central_does_not(services, monkeypatch):
    monkeypatch.setattr(api, '_ensure_frappe_session', lambda _reuse: None)
    monkeypatch.setattr(frappe, 'destroy', lambda: None)
    telemetry._send_errors(telemetry._settings())
    services.seen.clear()
    assert call_api('lease', {}) == ('500', 'control_unavailable')
    telemetry.publish()
    [(_, sent)] = services.seen['/v1/logs/ingest']
    assert any(line['message'].startswith('KeyError in enforcement.py:') for line in sent['lines'])
    services.answers['token'] = 500
    assert call_api('datum-token', dict(node='media-1')) == ('503', 'telemetry_unavailable')


def test_a_node_gets_only_its_own_token(services, monkeypatch, capsys):
    monkeypatch.setitem(os.environ, 'FLOCK_MEDIA_NODES', '1')
    node = node_access.authenticate(node_access.issue_secret('media-1')['secret'])
    with pytest.raises(ControlError, match='does not authorize'):
        node_access.authorize(node, 'datum-token', dict(node='media-2'))
    node_access.authorize(node, 'datum-token', dict(node='media-1'))
    answer = api._INTERNAL_ROUTES['datum-token'](dict(node='media-1'))
    assert (answer['url'], answer['token']) == (services.url, 'jwt-1')
    assert answer['expires_at'] > time.time() + 6 * 86400
    assert services.seen['token'][0][0].endswith('resource_id=flock%3Amedia-1')
    api._INTERNAL_ROUTES['tern-datum-token'](dict(node='media-1'))
    assert services.seen['token'][-1][0].endswith('resource_id=flock%3Atern%3Amedia-1')
    assert telemetry.control_token()['url'] == services.url
    assert services.seen['token'][-1][0].endswith('resource_id=flock%3Acontrol')
    for reserved in ('control', 'Control'):
        with pytest.raises(ControlError, match='invalid_request'):
            telemetry.node_token(dict(node=reserved))
    services.answers['token'] = 401
    with pytest.raises(ControlError, match='telemetry_unavailable'):
        telemetry.node_token(dict(node='media-3'))
    frappe.cache.delete_value(telemetry._token_key(telemetry._settings(), telemetry.CONTROL))
    capsys.readouterr()
    assert telemetry.control_token() == {'code': 'telemetry_unavailable'}
    assert capsys.readouterr().out == ''


def test_pilot_keeps_the_token_out_of_its_processes(monkeypatch, tmp_path, services):
    monkeypatch.setattr(frappe, 'init', lambda **_: None)
    monkeypatch.setattr(frappe, 'connect', lambda: None)
    monkeypatch.setattr(os, 'environ', dict(os.environ))
    monkeypatch.setitem(frappe.local.conf['flock'], 'FLOCK_DATA_DIR', str(tmp_path))
    mask = os.umask(0o077)
    try:
        pilot.prepare('control.localhost')
    finally:
        os.umask(mask)
    assert 'FLOCK_CENTRAL_TOKEN' not in os.environ
    assert os.environ['FLOCK_DATUM_URL'] == services.url
