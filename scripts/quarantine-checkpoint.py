#!/usr/bin/env python3
"""Explicit operator request. Never edits a spool or prints credentials."""
import argparse
import json
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

_LOOPBACK_HOSTS = frozenset({'127.0.0.1', '::1', 'localhost'})
_MAX_RESPONSE_BYTES = 1024 * 1024


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, 'Redirects are disabled', headers, fp)


def _build_safe_opener():
    opener = urllib.request.OpenerDirector()
    for handler in (
        urllib.request.ProxyHandler(),
        urllib.request.HTTPHandler(),
        urllib.request.HTTPSHandler(),
        _NoRedirect(),
        urllib.request.HTTPErrorProcessor(),
        urllib.request.HTTPDefaultErrorHandler(),
    ):
        opener.add_handler(handler)
    return opener


def _validate_control_url(raw: str, allow_insecure_http: bool) -> str:
    if not raw or any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise SystemExit('Invalid control URL')
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ('https', 'http') or not parsed.hostname:
        raise SystemExit('Control URL must use https:// or http://')
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise SystemExit('Control URL must not include credentials, query or fragment')
    if parsed.scheme == 'http' and parsed.hostname.lower() not in _LOOPBACK_HOSTS and not allow_insecure_http:
        raise SystemExit('Control URL must use https:// for non-loopback hosts (pass --allow-insecure-http to override)')
    return raw.rstrip('/')


p = argparse.ArgumentParser()
p.add_argument('--checkpoint', required=True, type=Path)
p.add_argument('--reason', required=True)
p.add_argument('--operator-credential-file', required=True, type=Path)
p.add_argument('--control', default='http://127.0.0.1:8020')
p.add_argument('--allow-insecure-http', action='store_true')
p.add_argument('--recovery-evidence', type=Path)
a = p.parse_args()
control_url = _validate_control_url(a.control, a.allow_insecure_http)
body = dict(checkpoint=a.checkpoint.read_bytes().decode('utf-8'), reason=a.reason)
if a.recovery_evidence:
    body['recovery'] = json.loads(a.recovery_evidence.read_text())
payload = json.dumps(body).encode()
token = a.operator_credential_file.read_text().strip()
if not token or any(ord(ch) < 32 or ord(ch) == 127 for ch in token):
    raise SystemExit('Invalid operator credential')
request = urllib.request.Request(
    control_url + '/operator/v1/usage-quarantine',
    data=payload,
    headers={
        'Authorization': 'Bearer ' + token,
        'X-Flock-Protocol': '1',
        'Content-Type': 'application/json',
    },
)
with _build_safe_opener().open(request, timeout=10) as response:
    chunks = []
    total = 0
    while True:
        chunk = response.read(min(65536, _MAX_RESPONSE_BYTES - total + 1))
        if not chunk:
            break
        total += len(chunk)
        if total > _MAX_RESPONSE_BYTES:
            raise SystemExit('Control response exceeded 1 MiB limit')
        chunks.append(chunk)
    remaining = getattr(response, 'length', None)
    if isinstance(remaining, int) and remaining > 0:
        raise SystemExit('Incomplete control response body')
    print(b''.join(chunks).decode())
