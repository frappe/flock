"""Wire checks of stock lifetime and supervised relay authority."""
import argparse
import base64
import concurrent.futures
import hashlib
import hmac
import os
import runpy
import socket
import struct
import time

p = runpy.run_path('scripts/probe-turn.py')
attr, session = p['attr'], p['session']
COOKIE = p['COOKIE']
ALLOCATE_UDP = attr(25, b'\x11\0\0\0')
PROTOCOLS = ('udp', 'tcp', 'tls')
STOCK_LIFETIME = 300
CUTOFF_SECONDS = .5


class Allocation:
    def __init__(self, protocol, expiry, label):
        self.protocol = protocol
        self.expiry = expiry
        self.client, self.request = session(protocol)
        self.peer = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            _, challenge = self.request(3, [ALLOCATE_UDP])
            username = f'{expiry}:alpha:expiry-probe:{label}'.encode()
            password = base64.b64encode(hmac.new(p['secret'], username, hashlib.sha1).digest())
            realm, nonce = challenge[20], challenge[21]
            self.key = hashlib.md5(username + b':' + realm + b':' + password).digest()
            self.auth = [attr(6, username), attr(20, realm), attr(21, nonce)]
            t, a = self.request(3, [ALLOCATE_UDP] + self.auth, self.key)
            assert t == 0x103, (protocol, 'allocation rejected', p['code'](a))
            lifetime = struct.unpack('!I', a[13])[0]
            assert lifetime == STOCK_LIFETIME, (protocol, 'advertised lifetime', lifetime)
            addr = bytes(x ^ y for x, y in zip(a[22][4:8], COOKIE.to_bytes(4, 'big')))
            port = struct.unpack('!H', a[22][2:4])[0] ^ (COOKIE >> 16)
            self.relay = socket.inet_ntoa(addr), port
            self.peer.bind(('127.0.0.1', 0))
            encoded = struct.pack('!BBH', 0, 1, self.peer.getsockname()[1] ^ (COOKIE >> 16))
            encoded += bytes(x ^ y for x, y in zip(socket.inet_aton('127.0.0.1'), COOKIE.to_bytes(4, 'big')))
            t, a = self.request(8, [attr(18, encoded)] + self.auth, self.key)
            assert t == 0x108, (protocol, 'permission rejected', p['code'](a))
            self.client.settimeout(.035)
            self.closed = False
            self.buffer = b''
        except BaseException:
            self.close()
            raise

    def round_trip(self):
        payload = os.urandom(16)
        self.peer.sendto(payload, self.relay)
        if self.closed:
            return False
        while True:
            try:
                data = self.client.recv(65535)
            except (TimeoutError, ConnectionError):
                return False
            if not data:
                self.closed = True
                return False
            self.buffer += data
            while len(self.buffer) >= 20:
                length = 20 + struct.unpack('!H', self.buffer[2:4])[0]
                if len(self.buffer) < length:
                    break
                t, attrs = p['parse'](self.buffer[:length])
                self.buffer = self.buffer[length:]
                if t == 0x17 and attrs.get(19) == payload:
                    return True

    def close(self):
        self.client.close()
        self.peer.close()


def wire():
    # The stock-service probes and all three relay protocols are independent;
    # run them together so the expiry window is observed once, not three times.
    expiry = int(time.time()) + 2

    def protocol_run(protocol):
        allocation = Allocation(protocol, expiry, protocol)
        try:
            last = 0.
            while time.time() < expiry + .8:
                sent = time.time()
                if allocation.round_trip():
                    last = sent
                    assert sent < expiry + CUTOFF_SECONDS, (protocol, 'media after cutoff')
                time.sleep(.02)
            assert last >= expiry - .2, (protocol, 'relay closed before credential deadline', last-expiry)
            return protocol, last
        finally:
            allocation.close()

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(PROTOCOLS) + 1) as pool:
        probe = pool.submit(p['probe'])
        futures = [pool.submit(protocol_run, protocol) for protocol in PROTOCOLS]
        for future in concurrent.futures.as_completed(futures):
            protocol, last = future.result()
            print(f'{protocol}: advertised={STOCK_LIFETIME}s last_relayed_send_ms={round((last-expiry)*1000)}')
        probe.result()


def load(count):
    # One wave expires on an exact UTC second, with fresh allocations already
    # in service. Check that cancellation leaves each fresh allocation live.
    old_end = int(time.time()) + 5
    new_end = old_end + 8
    old, fresh = [], []
    def create(i, end, label):
        return Allocation(PROTOCOLS[i % len(PROTOCOLS)], end, f'{label}-{i}')
    def wave(pool, end, label, target):
        futures = [pool.submit(create, i, end, label) for i in range(count)]
        for future in concurrent.futures.as_completed(futures):
            target.append(future.result())
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=48) as pool:
            wave(pool, old_end, 'old', old)
            assert all(pool.map(Allocation.round_trip, old)), 'old allocations must relay before expiry'
            wave(pool, new_end, 'fresh', fresh)
            # This checks both sides of the UTC second boundary.
            time.sleep(max(0, old_end - time.time() - .7))
            assert all(pool.map(Allocation.round_trip, old)), 'valid allocation ended before its UTC deadline'
            assert all(pool.map(Allocation.round_trip, fresh)), 'fresh allocation did not relay'
            time.sleep(max(0, old_end - time.time() + CUTOFF_SECONDS))
            assert not any(pool.map(Allocation.round_trip, old)), 'old allocation still relayed after its cutoff'
            assert all(pool.map(Allocation.round_trip, fresh)), 'fresh allocation ended with the old wave'
            print(f'old={len(old)} renewed={len(fresh)} overlap={len(old)+len(fresh)} cutoff={CUTOFF_SECONDS}s')
    finally:
        for allocation in old + fresh:
            allocation.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--load', type=int, help='number of simultaneous allocations per wave')
    args = parser.parse_args()
    if args.load:
        load(args.load)
    else:
        wire()
