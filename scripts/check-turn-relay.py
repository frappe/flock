"""Check that a running relay reaches the allowed peers and nothing else.

A relay can accept logins and still refuse every media server, or relay to any address (ADR 0002).
This makes one allocation with the relay's own configuration, asks for a permission towards each
allowed peer and towards an address nobody uses, and exits with an error unless only the allowed
peers are accepted.
"""
import argparse
import base64
import hashlib
import hmac
import os
import socket
import struct
import sys
import time
from pathlib import Path

MAGIC = 0x2112A442
ALLOCATE, REFRESH, CREATE_PERMISSION = 0x003, 0x004, 0x008
USERNAME, INTEGRITY, ERROR, LIFETIME, PEER, REALM, NONCE, RELAYED, TRANSPORT = (
    0x006, 0x008, 0x009, 0x00D, 0x012, 0x014, 0x015, 0x016, 0x019)
UNAUTHORIZED, STALE_NONCE, FORBIDDEN = 401, 438, 403
OUTSIDE = '192.0.2.1'
START_SECONDS = 5


class Broken(Exception):
    pass


def settings(path):
    values = {}
    for line in path.read_text(encoding='utf8').splitlines():
        name, _, value = line.partition('=')
        values.setdefault(name, []).append(value)
    return values


def attribute(kind, value):
    return struct.pack('!HH', kind, len(value)) + value + bytes(-len(value) % 4)


def xor_address(ip, port=0):
    packed = struct.unpack('!I', socket.inet_aton(ip))[0]
    return struct.pack('!BBHI', 0, 1, port ^ (MAGIC >> 16), packed ^ MAGIC)


def read_address(value):
    return socket.inet_ntoa(struct.pack('!I', struct.unpack('!I', value[4:8])[0] ^ MAGIC))


class Client:
    def __init__(self, address, secret):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.settimeout(.5)
        self.sock.connect(address)
        self.username = f'{int(time.time()) + 60}:relay-check'.encode()
        self.password = base64.b64encode(hmac.new(secret, self.username, hashlib.sha1).digest())
        self.realm = self.nonce = b''

    def exchange(self, method, body):
        transaction = os.urandom(12)
        if self.nonce:
            body += attribute(USERNAME, self.username) + attribute(REALM, self.realm) + attribute(NONCE, self.nonce)
            key = hashlib.md5(b':'.join((self.username, self.realm, self.password)), usedforsecurity=False).digest()
            header = struct.pack('!HHI', method, len(body) + 24, MAGIC) + transaction
            body += attribute(INTEGRITY, hmac.new(key, header + body, hashlib.sha1).digest())
        self.sock.send(struct.pack('!HHI', method, len(body), MAGIC) + transaction + body)
        while True:
            reply = self.sock.recv(2048)
            if reply[8:20] == transaction:
                break
        found, at = {}, 20
        while at + 4 <= len(reply):
            kind, length = struct.unpack('!HH', reply[at:at + 4])
            found[kind] = reply[at + 4:at + 4 + length]
            at += 4 + length + -length % 4
        error = found.get(ERROR)
        return (error[2] * 100 + error[3] if error else 0), found

    def request(self, method, body):
        code, found = self.exchange(method, body)
        if code in (UNAUTHORIZED, STALE_NONCE) and REALM in found and NONCE in found:
            self.realm, self.nonce = found[REALM], found[NONCE]
            code, found = self.exchange(method, body)
        return code, found

    def allocate(self):
        end = time.monotonic() + START_SECONDS
        while True:
            try:
                return self.request(ALLOCATE, attribute(TRANSPORT, bytes((socket.IPPROTO_UDP, 0, 0, 0))))
            except OSError as error:
                if time.monotonic() >= end:
                    raise Broken('the relay does not answer') from error
                time.sleep(.1)

    def permission(self, ip):
        return self.request(CREATE_PERMISSION, attribute(PEER, xor_address(ip)))[0]


def check(config):
    listen, port = config['listening-ip'][0], int(config['listening-port'][0])
    client = Client(('127.0.0.1' if listen == '0.0.0.0' else listen, port), config['static-auth-secret'][0].encode())
    with client.sock:
        code, found = client.allocate()
        if code:
            raise Broken(f'the relay refused an allocation ({code})')
        try:
            advertised = config.get('external-ip', config['relay-ip'])[0].split('/')[0]
            if read_address(found[RELAYED]) != advertised:
                raise Broken(f'the relay gives out {read_address(found[RELAYED])} instead of {advertised}')
            for peer in config['allowed-peer-ip']:
                if code := client.permission(peer):
                    raise Broken(f'the relay refuses the media server {peer} ({code})')
            if client.permission(OUTSIDE) != FORBIDDEN:
                raise Broken('the relay accepts addresses that are not media servers')
        finally:
            client.request(REFRESH, attribute(LIFETIME, bytes(4)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('config', type=Path, help='the turnserver.conf that the running relay uses')
    try:
        check(settings(parser.parse_args().config))
    except (Broken, OSError) as error:
        sys.exit(f'TURN relay check failed: {error}')
    print('TURN relay check passed')


if __name__ == '__main__':
    main()
