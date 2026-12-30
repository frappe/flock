import os
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

import frappe
import pytest
from werkzeug.exceptions import HTTPException
from werkzeug.test import EnvironBuilder
from werkzeug.wrappers import Request

from flock_control import pilot, public_api


@pytest.fixture
def conf(monkeypatch):
    values = frappe._dict()
    monkeypatch.setattr(frappe.local, 'conf', values, raising=False)
    return values


def test_settings_accept_only_flock_names(conf):
    conf.flock = {'PRIVATE_IP': '10.0.0.2', 'FLOCK_RECORDING': 1, 'STT_URL': None}
    assert pilot.settings() == {'PRIVATE_IP': '10.0.0.2', 'FLOCK_RECORDING': '1'}
    conf.flock = {'PATH': '/tmp', 'NODE_OPTIONS': '--require=/tmp/x'}
    with pytest.raises(SystemExit, match='NODE_OPTIONS, PATH'):
        pilot.settings()


def test_internal_api_listens_on_loopback_and_the_private_address(monkeypatch):
    monkeypatch.setitem(os.environ, 'CONTROL_PORT', '8020')
    monkeypatch.setitem(os.environ, 'PRIVATE_IP', 'fdaa::2')
    argv = pilot._internal()
    assert [argv[i + 1] for i, part in enumerate(argv) if part == '--bind'] == ['127.0.0.1:8020', '[fdaa::2]:8020']
    for address in ('203.0.113.10', '127.0.0.1', '::1'):
        monkeypatch.setitem(os.environ, 'PRIVATE_IP', address)
        with pytest.raises(SystemExit, match='private address'):
            pilot._internal()


def test_recording_gives_way_to_control():
    script = ('import os; from flock_control.pilot import _yield_to_control as limit; limit(); '
              'print(os.nice(0), open("/proc/self/oom_score_adj").read())')
    nice, oom = subprocess.run([sys.executable, '-c', script], capture_output=True, text=True, check=True).stdout.split()
    assert int(nice) == os.nice(0) + 5 and oom == '900'


def _forward(monkeypatch, path, **options):
    monkeypatch.setattr(frappe.local, 'request', Request(EnvironBuilder(path=path, **options).get_environ()), raising=False)
    with pytest.raises(HTTPException) as raised:
        public_api.forward()
    return raised.value.get_response()


def test_only_the_public_api_is_forwarded(monkeypatch, conf):
    seen = []

    class Gateway(BaseHTTPRequestHandler):
        def do_POST(self):
            seen.append((self.path, dict(self.headers), self.rfile.read(int(self.headers['content-length']))))
            self.send_response(403)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', '2')
            self.end_headers()
            self.wfile.write(b'{}')

        def log_message(self, *_args):
            pass

    server = HTTPServer(('127.0.0.1', 0), Gateway)
    Thread(target=server.serve_forever, daemon=True).start()
    conf.flock = {'SERVER_PORT': server.server_port}
    response = _forward(monkeypatch, '/v1/grants', method='POST', query_string='a=1', data=b'{"room":"x"}',
                        headers={'Authorization': 'Bearer secret', 'Cookie': 'sid=private'})
    assert (response.status_code, response.get_data()) == (403, b'{}')
    drained = Request(EnvironBuilder(path='/v1/grants', method='POST', data=b'{"room":"cached"}',
                                     headers={'Content-Type': 'application/json'}).get_environ())
    assert drained.get_data() == b'{"room":"cached"}'
    monkeypatch.setattr(frappe.local, 'request', drained, raising=False)
    with pytest.raises(HTTPException) as cached_exc:
        public_api.forward()
    assert cached_exc.value.get_response().status_code == 403
    assert _forward(monkeypatch, '/v1/grants', method='POST', data=b'x' * (256 * 1024 + 1)).status_code == 413
    for path in ('/v1/operations/order.1:a@b', '/v1/a%3Fb%2523'):
        _forward(monkeypatch, path, method='POST', data=b'{}')
    server.shutdown()
    server.server_close()
    [(path, headers, body), (cached_path, _, cached_body), (operation, *_), (odd, *_)] = seen
    assert (cached_path, cached_body) == ('/v1/grants', b'{"room":"cached"}')
    assert (operation, odd) == ('/v1/operations/order.1:a@b', '/v1/a%3Fb%2523')
    assert (path, headers['Authorization'], body) == ('/v1/grants?a=1', 'Bearer secret', b'{"room":"x"}')
    assert 'Cookie' not in headers
    assert _forward(monkeypatch, '/v1/grants', method='POST', data=b'{}').status_code == 503

    for path in ('/app', '/', '/v1', '/v1/', '/v1/../metrics', '/v1/a/../../metrics', '/v1/./x', '/v1//metrics', '/v1/grants/'):
        environ = EnvironBuilder().get_environ()
        environ['PATH_INFO'] = path
        monkeypatch.setattr(frappe.local, 'request', Request(environ))
        assert public_api.forward() is None, path


def test_hosted_control_runs_its_jobs_when_nobody_opens_desk(session, monkeypatch):
    from frappe.utils import scheduler

    from flock_control.schema import keep_scheduler_awake

    monkeypatch.setattr(frappe.local, 'site', 'flock.frappe.cloud')
    monkeypatch.setitem(frappe.local.conf, 'developer_mode', 0)
    frappe.db.sql('update tabUser set last_active=null')

    def dormant():
        frappe.local.system_settings = frappe.get_doc('System Settings')
        return scheduler.is_dormant.__wrapped__()

    frappe.db.set_single_value('System Settings', 'dormant_days', 4)
    assert dormant()
    keep_scheduler_awake()
    assert not dormant()
