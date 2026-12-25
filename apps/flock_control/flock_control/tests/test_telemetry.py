"""What Flock sends to Datum: Control's metrics and errors, and a token for each Media Node."""
import json
import os
import time
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

import frappe
import pytest

from flock_control import api, pilot, telemetry
from flock_control.authority import node_access, nodes
from flock_control.authority.operations import ControlError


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

    def samples(self):
        return {(row['metric'], *row['labels'].values()): row['value'] for row in self.seen['/v1/ingest'][-1][1]['samples']}


@pytest.fixture
def services(session, monkeypatch):
    services = Services()
    region = 'region-' + session['project']
    monkeypatch.setitem(frappe.local.conf, 'flock', dict(
        FLOCK_DATUM_URL=services.url, FLOCK_DATUM_REGION=region, FLOCK_CENTRAL_URL=services.url + '/', FLOCK_CENTRAL_TOKEN='shared'))
    monkeypatch.setattr(telemetry, '_recorded', {})
    frappe.cache.delete_value(telemetry.CURSOR)
    services.region = region
    yield services
    frappe.cache.delete_value(telemetry.CURSOR)
    services.server.shutdown()
    services.server.server_close()


def finish(session, name, kind, state, *, size=1, age=0):
    now = int(time.time() * 1000)
    run = name.ljust(32, '0')
    frappe.db.sql("""insert into jb_processing_run
        (id,kind,project,session,pool,gateway,configuration,output_refs,state,owner_until,retry_at)
        values (%s,%s,%s,%s,'test','test','{}','{}',%s,0,%s)""",
        (run, kind, session['project'], session['session'], state, now - age))
    frappe.db.sql("""insert into jb_capture (id,job,project,room,started,title,names,gaps,bytes,allowance,last_seen)
        values (%s,%s,%s,'room',0,'','{}','[]',%s,0,0)""", (run, run, session['project'], size))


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
    before = {(row['metric'], *row['labels'].values()): row['value'] for row in telemetry.collect()}
    finish(session, 'a1', 'recording', 'failed')
    finish(session, 'a2', 'recording', 'failed', age=2 * 3600 * 1000)
    finish(session, 'a3', 'batch_transcription', 'failed')
    finish(session, 'a4', 'batch_transcription', 'failed', size=0)
    for node in ('up', 'quiet', 'retired'):
        nodes.heartbeat(dict(node=node, signaling_url=f'wss://{node}.example.com/signal', participants=0, workers=2))
    frappe.db.set_value('Media Node', 'quiet', dict(status='Draining', heartbeat_at='2026-01-01'))
    nodes.set_status('retired', 'Retired')
    telemetry.publish(backup_at=time.time() - 7200)
    after = services.samples()

    def added(*key):
        return after[key] - before.get(key, 0)

    assert added('flock_recordings_finished_last_hour', 'failed') == 1
    assert added('flock_transcripts_finished_last_hour', 'failed') == 1
    assert added('flock_transcripts_finished_last_hour', 'no_audio') == 1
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

    def explode():
        raise KeyError('what somebody said')

    for _ in range(2):
        try:
            explode()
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


def test_a_node_gets_only_its_own_token(services, monkeypatch):
    monkeypatch.setitem(os.environ, 'FLOCK_MEDIA_NODES', '1')
    node = node_access.authenticate(node_access.issue_secret('media-1')['secret'])
    with pytest.raises(ControlError, match='does not authorize'):
        node_access.authorize(node, 'datum-token', dict(node='media-2'))
    node_access.authorize(node, 'datum-token', dict(node='media-1'))
    answer = api._INTERNAL_ROUTES['datum-token'](dict(node='media-1'))
    assert (answer['url'], answer['token']) == (services.url, 'jwt-1')
    assert answer['expires_at'] > time.time() + 6 * 86400
    assert services.seen['token'][0][0].endswith('resource_id=flock%3Amedia-1')
    with pytest.raises(ControlError, match='invalid_request'):
        telemetry.node_token(dict(node='control'))
    services.answers['token'] = 401
    with pytest.raises(ControlError, match='telemetry_unavailable'):
        telemetry.node_token(dict(node='media-3'))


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
