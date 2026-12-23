import os
from ipaddress import ip_address, ip_network

PRIVATE = [ip_network(n) for n in ('127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7')]


def is_private(host):
    try:
        address = ip_address(host)
    except ValueError:
        return False
    return any(address in network for network in PRIVATE)


def on_starting(server):
    """The whole app is Control's internal API, so it never listens on a public address (ADR 0063)."""
    if os.environ.get('LISTEN_FDS'):
        raise SystemExit('Control refuses to listen on sockets it did not open itself')
    for address in server.cfg.address:
        if not isinstance(address, str) and not (isinstance(address, tuple) and is_private(address[0])):
            host = address[0] if isinstance(address, tuple) else f'descriptor {address}'
            raise SystemExit(f'Control refuses to listen on {host}: its internal API needs a loopback or private address')


def post_worker_init(worker):
    from flock_control.api import warm_worker
    warm_worker()
