from ipaddress import ip_address, ip_network

PRIVATE = [ip_network(n) for n in ('127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7')]


def is_private(host):
    try:
        address = ip_address(host)
    except ValueError:
        return False
    return any(address in network for network in PRIVATE)


def pre_fork(server, worker):
    """The whole app is Control's internal API, so no worker serves a public socket (ADR 0063).

    Checks the open sockets, because Gunicorn can also inherit them or replace them on reload."""
    from gunicorn.errors import HaltServer
    if server.cfg.reuse_port:
        raise HaltServer('Control refuses --reuse-port: workers would open sockets that cannot be checked first')
    for listener in server.LISTENERS:
        address = listener.getsockname()
        if isinstance(address, tuple) and not is_private(address[0]):
            raise HaltServer(f'Control refuses to listen on {address[0]}: its internal API needs a loopback or private address')


def post_worker_init(worker):
    from flock_control.api import warm_worker
    warm_worker()
