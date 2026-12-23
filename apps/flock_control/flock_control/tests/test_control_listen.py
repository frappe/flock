"""Control's internal API is served only on loopback and private addresses."""
import os
import signal
import socket
import subprocess
import sys
from pathlib import Path

import pytest

from flock_control import gunicorn_conf

REFUSED = 'Control refuses to listen on 0.0.0.0'


@pytest.mark.parametrize('host', ['127.0.0.1', '::1', '10.0.0.4', '172.31.0.1', '192.168.1.2', 'fdaa:1::7'])
def test_private_addresses(host):
    assert gunicorn_conf.is_private(host)


@pytest.mark.parametrize('host', ['0.0.0.0', '::', '203.0.113.10', '172.32.0.1', '100.64.0.1', '2001:db8::1', 'control.example.com', ''])
def test_other_addresses(host):
    assert not gunicorn_conf.is_private(host)


@pytest.fixture
def serve(tmp_path):
    (tmp_path / 'app.py').write_text('def application(environ, start_response):\n    return []\n')
    config = tmp_path / 'conf.py'
    hook = f'import sys\nsys.path.insert(0, {str(Path(gunicorn_conf.__file__).parent)!r})\nfrom gunicorn_conf import pre_fork\n'
    config.write_text(hook)
    running = []

    def start(*binds, **options):
        args = [value for bind in binds for value in ('--bind', bind)]
        process = subprocess.Popen([sys.executable, '-m', 'gunicorn', '--config', str(config), *args, 'app:application'],
                                   cwd=tmp_path, stderr=subprocess.PIPE, text=True, **options)
        running.append(process)
        return process

    start.reconfigure = lambda line: config.write_text(hook + line)
    yield start
    for process in running:
        process.kill()
        process.communicate()


def test_a_public_address_stops_control(serve):
    process = serve('127.0.0.1:0', '0.0.0.0:0')
    assert REFUSED in process.communicate(timeout=20)[1]
    assert process.returncode == 1


def test_workers_may_not_open_their_own_sockets(serve):
    serve.reconfigure('reuse_port = True\n')
    process = serve('127.0.0.1:0')
    assert 'Control refuses --reuse-port' in process.communicate(timeout=20)[1]
    assert process.returncode == 1


def test_an_inherited_public_socket_stops_control(serve):
    with socket.create_server(('0.0.0.0', 0)) as public:
        fd = public.fileno()
        for binds, env in (((f'fd://{fd}',), {}), (('127.0.0.1:0',), dict(GUNICORN_PID=str(os.getpid()), GUNICORN_FD=str(fd)))):
            process = serve(*binds, pass_fds=(fd,), env={**os.environ, **env})
            assert REFUSED in process.communicate(timeout=20)[1]
            assert process.returncode == 1


def test_a_reload_onto_a_public_address_stops_control(serve):
    serve.reconfigure("bind = '127.0.0.1:0'\n")
    process = serve()
    for line in process.stderr:
        if 'Booting worker' in line:
            break
    serve.reconfigure("bind = '0.0.0.0:0'\n")
    process.send_signal(signal.SIGHUP)
    assert REFUSED in process.communicate(timeout=20)[1]
    assert process.returncode == 1
