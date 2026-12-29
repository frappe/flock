#!/usr/bin/env python3
"""Relay to the allowed peers only, with the configuration a public host generates, on every host layout."""
from contextlib import contextmanager
import os
from pathlib import Path
import runpy
import signal
import socket
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BINARY = Path(os.environ.get('TURN_TEST_BINARY', ROOT / '.dev/turn/bin/turnserver')).resolve()
PORT, TLS, CLI = 23479, 25350, 25767
PUBLIC, OTHER_HOST = '198.51.100.7', '203.0.113.9'
TOOL = runpy.run_path(str(ROOT / 'scripts/check-turn-relay.py'))


def own_address():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.connect((PUBLIC, 9))
        return sock.getsockname()[0]


@contextmanager
def relay(tmp, env, edit=None):
    config = tmp / 'turnserver.conf'
    base = {k: v for k, v in os.environ.items() if not k.startswith(('TURN_', 'RTC_', 'PUBLIC_IP'))}
    subprocess.run(['node', ROOT / 'scripts/configure-turn.mjs'], check=True, env=dict(
        base, FLOCK_PROFILE='public', TURN_CONFIG_FILE=str(config), FLOCK_DATA_DIR=str(tmp),
        TURN_INSTALL_PREFIX=str(BINARY.parent.parent), TURN_PORT=str(PORT), TURN_TLS_PORT=str(TLS),
        TURN_CLI_PORT=str(CLI), TURN_MIN_PORT='55500', TURN_MAX_PORT='55599', **env))
    if edit:
        config.write_text(edit(config.read_text()))
    with (tmp / 'log').open('w') as log, subprocess.Popen(
            [BINARY, '-c', config], stdout=log, stderr=subprocess.STDOUT,
            env=dict(base, LD_LIBRARY_PATH=str(BINARY.parent.parent / 'lib'))) as server:
        try:
            yield config
        finally:
            server.send_signal(signal.SIGKILL)


def run_check(config):
    done = subprocess.run([sys.executable, ROOT / 'scripts/check-turn-relay.py', config],
                          capture_output=True, text=True, timeout=20)
    return done.returncode, (done.stdout + done.stderr).strip()


def echoes(config, peer):
    """Send through the relay to a socket on this host and wait for its answer."""
    secret = TOOL['settings'](config)['static-auth-secret'][0].encode()
    client = TOOL['Client'](('127.0.0.1', PORT), secret)
    with client.sock, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as media:
        media.bind(('0.0.0.0', 0))
        media.settimeout(2)
        assert client.allocate()[0] == 0
        assert client.permission(peer) == 0
        body = TOOL['attribute'](TOOL['PEER'], TOOL['xor_address'](peer, media.getsockname()[1]))
        body += TOOL['attribute'](0x013, b'ping')
        client.sock.send(TOOL['struct'].pack('!HHI', 0x016, len(body), TOOL['MAGIC']) + os.urandom(12) + body)
        data, source = media.recvfrom(99)
        assert data == b'ping'
        media.sendto(b'pong', source)
        client.sock.settimeout(2)
        return b'pong' in client.sock.recv(2048)


def broken(config):
    code, output = run_check(config)
    assert code != 0, output
    return output


def main():
    own = own_address()
    assert own not in (PUBLIC, '0.0.0.0', '127.0.0.1'), 'this test needs a network address'

    def old(text):
        kept = [line for line in text.splitlines() if not line.startswith(('relay-ip=', 'external-ip=', f'allowed-peer-ip={own}'))]
        return '\n'.join([*kept, 'relay-ip=0.0.0.0', f'external-ip={PUBLIC}/0.0.0.0', ''])

    def unreachable_media(text):
        return text.replace(f'allowed-peer-ip={own}\n', '')

    def open_relay(text):
        return '\n'.join(line for line in text.splitlines() if not line.startswith('denied-peer-ip=')) + '\n'

    with tempfile.TemporaryDirectory(prefix='flock-relay-', dir=os.environ.get('TURN_TEST_TMPDIR', '/dev/shm')) as directory:
        tmp = Path(directory)
        for name, env, peer in (
            ('public address translated to a private one', {'PUBLIC_IP': PUBLIC}, PUBLIC),
            ('public address on this host', {'PUBLIC_IP': own}, own),
            ('media on another host', {'PUBLIC_IP': PUBLIC, 'TURN_ALLOWED_PEER_IPS': OTHER_HOST}, None),
        ):
            with relay(tmp, env) as config:
                assert run_check(config) == (0, 'TURN relay check passed'), (name, run_check(config))
                assert not peer or echoes(config, peer), name
                if not peer:
                    client = TOOL['Client'](('127.0.0.1', PORT), TOOL['settings'](config)['static-auth-secret'][0].encode())
                    with client.sock:
                        assert client.allocate()[0] == 0
                        assert client.permission(PUBLIC) == client.permission(own) == TOOL['FORBIDDEN'], name
            print(f'{name}: only the media server is reachable', flush=True)
        with relay(tmp, {'PUBLIC_IP': PUBLIC}, old) as config:
            assert f'gives out {own} instead of {PUBLIC}' in broken(config)
        with relay(tmp, {'PUBLIC_IP': PUBLIC}, unreachable_media) as config:
            assert f'refuses the media server {PUBLIC}' in broken(config)
        with relay(tmp, {'PUBLIC_IP': PUBLIC}, open_relay) as config:
            assert 'accepts addresses that are not media servers' in broken(config)
        print('a wrong address, a refused media server and an open relay fail the check', flush=True)
        assert 'does not answer' in broken(config)
        print('a relay that is down fails the check', flush=True)


if __name__ == '__main__':
    main()
