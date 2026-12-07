"""Allocate two real relay paths per pilot member, then release owned allocations."""
import base64
import hashlib
import hmac
import os
from pathlib import Path
import socket
import struct
import time

COOKIE = 0x2112A442


def attribute(kind, value):
    return struct.pack('!HH', kind, len(value)) + value + b'\0' * (-len(value) % 4)


def request(sock, kind, attributes, key=None):
    body = b''.join(attributes)
    transaction = os.urandom(12)
    header = struct.pack('!HHI12s', kind, len(body) + (24 if key else 0), COOKIE, transaction)
    if key:
        body += attribute(8, hmac.new(key, header + body, hashlib.sha1).digest())
    sock.send(header + body)
    data = sock.recv(65535)
    assert data[8:20] == transaction, 'TURN transaction mismatch'
    result, size = struct.unpack('!HH', data[:4])
    values, offset = {}, 20
    while offset < 20 + size:
        field, length = struct.unpack('!HH', data[offset:offset + 4])
        values[field] = data[offset + 4:offset + 4 + length]
        offset += 4 + (length + 3) // 4 * 4
    return result, values


secret = Path('.dev/suite-pilot/data/turn-secret').read_bytes().strip()
owned = []
try:
    for member in range(25):
        for direction in range(2):
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.settimeout(3)
            sock.connect((os.environ.get('TURN_LISTEN_IP', '127.0.0.1'), 13479))
            try:
                _, challenge = request(sock, 3, [attribute(25, b'\x11\0\0\0')])
                username = f'{int(time.time()) + 120}:group-proof-{member}-{direction}'.encode()
                password = base64.b64encode(hmac.new(secret, username, hashlib.sha1).digest())
                realm, nonce = challenge[20], challenge[21]
                key = hashlib.md5(username + b':' + realm + b':' + password).digest()
                auth = [attribute(6, username), attribute(20, realm), attribute(21, nonce)]
                result, values = request(sock, 3, [attribute(25, b'\x11\0\0\0'), *auth], key)
                error = ((values[9][2] & 7) * 100 + values[9][3]) if 9 in values else None
                assert result == 0x103, f'allocation {len(owned) + 1}/50 refused: {error}'
                owned.append((sock, auth, key))
                print(f'allocation {len(owned)}/50 accepted')
            except BaseException:
                sock.close()
                raise
finally:
    for sock, auth, key in owned:
        try:
            result, _ = request(sock, 4, [attribute(13, struct.pack('!I', 0)), *auth], key)
            assert result == 0x104, 'owned allocation release failed'
        finally:
            sock.close()
    print(f'released {len(owned)} owned allocations')
