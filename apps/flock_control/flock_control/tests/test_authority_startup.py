"""Cold framework bootstrap must not leak its transaction into a private request."""
import io
import json
import os
from pathlib import Path
import frappe
from flock_control.api import application


def test_health_after_framework_bootstrap_reads_starts_a_fresh_request_transaction(monkeypatch):
    connect=frappe.connect
    def bootstrap_read(*args,**kwargs):
        connect(*args,**kwargs)
        # Real MariaDB read models cold framework metadata/timezone initialization.
        frappe.db.sql('select resource_version from `tabProject` limit 1')
    monkeypatch.setattr(frappe,'connect',bootstrap_read)
    secret=Path(os.environ['FLOCK_DATA_DIR'],'fleet-secret').read_text().strip()
    status=[]
    result=application(dict(HTTP_AUTHORIZATION='Bearer '+secret,HTTP_X_FLOCK_PROTOCOL='1',REQUEST_METHOD='POST',PATH_INFO='/internal/v1/health',CONTENT_LENGTH='2',**{'wsgi.input':io.BytesIO(b'{}')}),lambda value,headers:status.append(value))
    assert status==['200 OK']
    assert json.loads(b''.join(result))['execution_protocols']==[1,2]


def test_legacy_protocol_header_is_rejected_for_workers_and_fleet(monkeypatch, tmp_path):
    secret = Path(os.environ['FLOCK_DATA_DIR'], 'fleet-secret').read_text().strip()
    (tmp_path / 'processing-workers').mkdir()
    (tmp_path / 'processing-workers' / 'transcription').write_text('k' * 64)
    (tmp_path / 'fleet-secret').write_text(secret)
    monkeypatch.setenv('FLOCK_DATA_DIR', str(tmp_path))

    def call(path, authorization, body):
        payload = json.dumps(body).encode()
        status = []
        result = application(dict(HTTP_AUTHORIZATION='Bearer ' + authorization, HTTP_X_JETBRIDGE_PROTOCOL='1',
                                  REQUEST_METHOD='POST', PATH_INFO=path, CONTENT_LENGTH=str(len(payload)),
                                  **{'wsgi.input': io.BytesIO(payload)}), lambda value, headers: status.append(value))
        return status[0], json.loads(b''.join(result))

    status, body = call('/internal/v1/transcription-claim', 'k' * 64, {'pool': 'transcription', 'worker': 'a' * 32})
    assert status == '403 Forbidden'
    assert body['code'] == 'unsupported_protocol'
    status, body = call('/internal/v1/health', secret, {})
    assert status == '403 Forbidden'
    assert body['code'] == 'unsupported_protocol'
