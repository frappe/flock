"""Control's internal API listens only on loopback and private addresses."""
from types import SimpleNamespace

import pytest

from flock_control import gunicorn_conf


def start(*addresses):
    gunicorn_conf.on_starting(SimpleNamespace(cfg=SimpleNamespace(address=list(addresses))))


def test_private_addresses_are_accepted():
    start(('127.0.0.1', 8020), ('fdaa:1::7', 8020))
    start(('10.0.0.4', 8020), ('172.31.0.1', 8020), ('192.168.1.2', 8020), '/run/control.sock')


@pytest.mark.parametrize('host', ['0.0.0.0', '::', '203.0.113.10', '172.32.0.1', '100.64.0.1', '2001:db8::1', 'control.example.com'])
def test_other_addresses_are_refused(host):
    with pytest.raises(SystemExit, match='refuses to listen'):
        start(('127.0.0.1', 8020), (host, 8020))


def test_sockets_opened_by_something_else_are_refused(monkeypatch):
    with pytest.raises(SystemExit, match='refuses to listen'):
        start(3)
    monkeypatch.setenv('LISTEN_FDS', '1')
    with pytest.raises(SystemExit, match='refuses to listen'):
        start(('127.0.0.1', 8020))
