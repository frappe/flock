"""Publish a TURN host's supervision health to gateways on other hosts.

The gateway issues relay credentials only while the allocation scanner is
alive (ADR 0030). On a separate TURN host the gateway cannot read the local
health file or /proc, so this server applies the same checks here and answers
how much longer the current heartbeat stays valid. Replies are signed with the
TURN shared secret and bound to the caller's nonce, so a stale or forged reply
cannot extend readiness (ADR 0035).

The same port serves /metrics to this host itself, for the Datum agent (ADR 0066).
"""
import argparse
import hashlib
import hmac
import json
import os
import re
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

NONCE = re.compile(r'[0-9a-f]{32}')
MARGIN_MS = 10
REQUEST_TIMEOUT_S = 2.0
MAX_HEADER_BYTES = 4096
MAX_CONCURRENT_REQUESTS = 32
MAX_PER_IP_REQUESTS = 4
HEALTH_KEY_DOMAIN = b'flock-turn-health-v1'
MIN_SECRET_BYTES = 16


class _DeadlineFile:
    def __init__(self, sock, deadline):
        self._sock = sock
        self._deadline = deadline
        self._buf = bytearray()
        self._total = 0

    def readline(self, size=-1):
        limit = MAX_HEADER_BYTES if size is None or size < 0 else min(size, MAX_HEADER_BYTES)
        while True:
            idx = self._buf.find(b'\n')
            if idx != -1:
                take = min(idx + 1, limit)
                out = bytes(self._buf[:take])
                del self._buf[:take]
                return out
            if len(self._buf) >= limit:
                out = bytes(self._buf[:limit])
                del self._buf[:limit]
                return out
            remaining = self._deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('request deadline exceeded')
            self._sock.settimeout(remaining)
            chunk = self._sock.recv(min(4096, MAX_HEADER_BYTES - self._total + 1))
            if not chunk:
                out = bytes(self._buf)
                self._buf.clear()
                return out
            self._total += len(chunk)
            if self._total > MAX_HEADER_BYTES:
                raise ValueError('headers too large')
            self._buf.extend(chunk)

    def close(self):
        self._buf.clear()


def now_ms():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000


def alive(process):
    pid, started = process.get('pid'), process.get('started')
    if not isinstance(pid, int) or pid <= 0 or not isinstance(started, str):
        return False
    try:
        fields = Path(f'/proc/{pid}/stat').read_text(encoding='ascii').rsplit(') ', 1)[1].split()
    except (OSError, IndexError):
        return False
    return fields[0] not in ('Z', 'X') and fields[19] == started


def sessions(health_file):
    try:
        count = json.loads(health_file.read_text(encoding='ascii')).get('sessions')
    except (OSError, ValueError, AttributeError):
        return None
    return count if type(count) is int else None


def from_this_host(connection, client):
    """A host reaches only its own addresses from that same address."""
    try:
        with socket.socket(connection.family, socket.SOCK_DGRAM) as probe:
            probe.connect(client)
            return probe.getsockname()[0] == client[0]
    except OSError:
        return False


def metrics(health_file):
    ready = assess(health_file)['status'] == 'ready'
    lines = ['# TYPE flock_tern_ready gauge', f'flock_tern_ready {int(ready)}']
    if ready and (count := sessions(health_file)) is not None:
        lines += ['# TYPE flock_tern_sessions gauge', f'flock_tern_sessions {count}']
    return '\n'.join(lines) + '\n'


def assess(health_file):
    """Ready state and remaining validity of the local supervisor heartbeat."""
    try:
        state = json.loads(health_file.read_text(encoding='ascii'))
        generation, heartbeat, deadline = state['generation'], state['heartbeat'], state['deadline']
        processes = state['processes']
    except (OSError, ValueError, KeyError, TypeError):
        return dict(status='unavailable')
    if not (isinstance(generation, str) and generation and isinstance(heartbeat, int)
            and isinstance(deadline, int) and isinstance(processes, list) and len(processes) == 3
            and all(isinstance(p, dict) and alive(p) for p in processes)):
        return dict(status='unavailable')
    now = now_ms()
    if heartbeat > now or now + MARGIN_MS >= deadline:
        return dict(status='unavailable')
    return dict(status='ready', generation=generation, remainingMs=deadline - now - MARGIN_MS)


def sign(secret, body):
    derived = hmac.new(secret, HEALTH_KEY_DOMAIN, hashlib.sha256).digest()
    return hmac.new(derived, body, hashlib.sha256).hexdigest()


def _load_auth_token():
    token = os.environ.get('TURN_HEALTH_AUTH_TOKEN', '').strip()
    if token:
        return token
    token_file = os.environ.get('TURN_HEALTH_AUTH_TOKEN_FILE', '').strip()
    if not token_file:
        return ''
    try:
        token = Path(token_file).read_text(encoding='utf8').strip()
    except OSError as error:
        raise SystemExit(f'Cannot read TURN_HEALTH_AUTH_TOKEN_FILE: {error}') from None
    if not token:
        raise SystemExit('TURN_HEALTH_AUTH_TOKEN_FILE is empty')
    return token


def _allowed_ips(bind_host=''):
    raw = os.environ.get('TURN_HEALTH_ALLOWED_IPS', '').strip()
    if not raw:
        return None
    allowed = {'127.0.0.1', '::1', '::ffff:127.0.0.1'} | {p.strip() for p in raw.split(',') if p.strip()}
    if bind_host and bind_host not in ('0.0.0.0', '::'):
        allowed.add(bind_host)
    return allowed


def handler(secret_file, health_file):
    auth_token = _load_auth_token()

    class Health(BaseHTTPRequestHandler):
        timeout = REQUEST_TIMEOUT_S

        def setup(self):
            self.connection = self.request
            self._deadline = time.monotonic() + REQUEST_TIMEOUT_S
            self.connection.settimeout(REQUEST_TIMEOUT_S)
            self.rfile = _DeadlineFile(self.connection, self._deadline)
            self.wfile = self.connection.makefile('wb', 0)

        def _write_bounded(self, body):
            left = self._deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError()
            self.connection.settimeout(max(0.05, left))
            self.wfile.write(body)

        def handle(self):
            self.close_connection = True
            try:
                self.handle_one_request()
            except (TimeoutError, ValueError, OSError):
                pass

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == '/metrics' and from_this_host(self.connection, self.client_address):
                body = metrics(health_file).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'text/plain; version=0.0.4')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self._write_bounded(body)
                return
            if auth_token:
                header = self.headers.get('Authorization', '')
                if not hmac.compare_digest(header, 'Bearer ' + auth_token):
                    self.send_error(403)
                    return
            nonce = parse_qs(url.query).get('nonce', [''])[0]
            if url.path != '/turn-health' or not NONCE.fullmatch(nonce):
                self.send_error(404)
                return
            try:
                secret = secret_file.read_text(encoding='utf8').strip().encode()
            except OSError:
                self.send_error(503)
                return
            if len(secret) < MIN_SECRET_BYTES:
                self.send_error(503)
                return
            body = json.dumps(dict(assess(health_file), nonce=nonce), separators=(',', ':')).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('X-Flock-Signature', sign(secret, body))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self._write_bounded(body)

        def log_message(self, format, *args):
            pass

    return Health


class HealthServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = MAX_CONCURRENT_REQUESTS

    def __init__(self, address, handler_class):
        if ':' in address[0]:
            self.address_family = socket.AF_INET6
        self._lock = threading.Lock()
        self._active = 0
        self._by_ip = {}
        self._allowed = _allowed_ips(address[0])
        super().__init__(address, handler_class)

    def _acquire(self, ip):
        with self._lock:
            if self._active >= MAX_CONCURRENT_REQUESTS or self._by_ip.get(ip, 0) >= MAX_PER_IP_REQUESTS:
                return False
            self._active += 1
            self._by_ip[ip] = self._by_ip.get(ip, 0) + 1
            return True

    def _release(self, ip):
        with self._lock:
            self._active = max(0, self._active - 1)
            remaining = self._by_ip.get(ip, 1) - 1
            if remaining > 0:
                self._by_ip[ip] = remaining
            else:
                self._by_ip.pop(ip, None)

    def process_request(self, request, client_address):
        ip = client_address[0] if client_address else ''
        if self._allowed is not None and ip not in self._allowed:
            self.shutdown_request(request)
            return
        if not self._acquire(ip):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._release(ip)
            raise

    def process_request_thread(self, request, client_address):
        ip = client_address[0] if client_address else ''
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._release(ip)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('listen', help='address to bind, e.g. 0.0.0.0')
    parser.add_argument('port', type=int)
    parser.add_argument('secret_file', type=Path)
    parser.add_argument('health_file', type=Path)
    args = parser.parse_args()
    HealthServer((args.listen, args.port), handler(args.secret_file, args.health_file)).serve_forever()


if __name__ == '__main__':
    main()
