"""Publish a TURN host's supervision health to gateways on other hosts.

The gateway issues relay credentials only while the allocation scanner is
alive (ADR 0030). On a separate TURN host the gateway cannot read the local
health file or /proc, so this server applies the same checks here and answers
how much longer the current heartbeat stays valid. Replies are signed with the
TURN shared secret and bound to the caller's nonce, so a stale or forged reply
cannot extend readiness (ADR 0035).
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
MAX_CONCURRENT_REQUESTS = 32
HEALTH_KEY_DOMAIN = b'flock-turn-health-v1'
MIN_SECRET_BYTES = 16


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


def handler(secret_file, health_file):
    auth_token = os.environ.get('TURN_HEALTH_AUTH_TOKEN', '').strip()

    class Health(BaseHTTPRequestHandler):
        timeout = REQUEST_TIMEOUT_S

        def do_GET(self):
            if auth_token:
                header = self.headers.get('Authorization', '')
                if not hmac.compare_digest(header, 'Bearer ' + auth_token):
                    self.send_error(403)
                    return
            url = urlsplit(self.path)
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
            self.wfile.write(body)

        def log_message(self, format, *args):
            pass

    return Health


class HealthServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = MAX_CONCURRENT_REQUESTS

    def __init__(self, address, handler_class):
        if ':' in address[0]:
            self.address_family = socket.AF_INET6
        self._slots = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)
        super().__init__(address, handler_class)

    def process_request(self, request, client_address):
        if not self._slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()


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
