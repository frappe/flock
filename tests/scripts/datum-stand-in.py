"""Central and Datum in one server for install tests: datum-stand-in.py PORT DIR.

It appends one JSON object to DIR/seen.jsonl for each write: the machine named in the token, the path, and the metrics
or log lines."""
import base64
import json
import struct
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


def varint(data, at):
    value = shift = 0
    while True:
        byte = data[at]
        value |= (byte & 0x7F) << shift
        at, shift = at + 1, shift + 7
        if byte < 0x80:
            return value, at


def unsnappy(data):
    size, at = varint(data, 0)
    out = bytearray()
    while at < len(data):
        tag = data[at]
        at += 1
        kind = tag & 3
        if kind == 0:
            length = tag >> 2
            if length >= 60:
                extra = length - 59
                length = int.from_bytes(data[at:at + extra], 'little')
                at += extra
            out += data[at:at + length + 1]
            at += length + 1
            continue
        if kind == 1:
            length, offset = ((tag >> 2) & 7) + 4, ((tag >> 5) << 8) | data[at]
            at += 1
        else:
            width = 2 if kind == 2 else 4
            length, offset = (tag >> 2) + 1, int.from_bytes(data[at:at + width], 'little')
            at += width
        for _ in range(length):
            out.append(out[-offset])
    assert len(out) == size
    return bytes(out)


def fields(message):
    at = 0
    while at < len(message):
        key, at = varint(message, at)
        if key & 7 == 0:
            value, at = varint(message, at)
        elif key & 7 == 1:
            value, at = message[at:at + 8], at + 8
        else:
            length, at = varint(message, at)
            value, at = message[at:at + length], at + length
        yield key >> 3, value


def remote_write(body):
    for number, series in fields(unsnappy(body)):
        if number != 1:
            continue
        labels, value = {}, None
        for part, content in fields(series):
            if part == 1:
                pair = dict(fields(content))
                labels[pair[1].decode()] = pair.get(2, b'').decode()
            elif part == 2:
                value = struct.unpack('<d', dict(fields(content)).get(1, bytes(8)))[0]
        yield dict(metric=labels.pop('__name__'), labels=labels, value=value)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers['X-Flock-Token'] != 'stand-in':
            return self.reply(403, {})
        machine = parse_qs(urlsplit(self.path).query)['resource_id'][0]
        token = 'jwt.' + base64.urlsafe_b64encode(machine.encode()).decode().rstrip('=')
        return self.reply(200, dict(message=dict(token=token, expires_in=7 * 86400)))

    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        token = self.headers['Authorization'].removeprefix('Bearer jwt.')
        machine = base64.urlsafe_b64decode(token + '=' * (-len(token) % 4)).decode()
        if self.path == '/v1/ingest/remote':
            sent = dict(samples=list(remote_write(body)))
        else:
            sent = json.loads(body)
            sent = sent if isinstance(sent, dict) else dict(lines=sent)
        with lock, seen.open('a') as file:
            file.write(json.dumps(dict(machine=machine, path=self.path, **sent)) + '\n')
        return self.reply(200, {})

    def reply(self, status, body):
        content = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Length', str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def log_message(self, *_args):
        pass


seen = Path(sys.argv[2]) / 'seen.jsonl'
lock = threading.Lock()
ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Handler).serve_forever()
