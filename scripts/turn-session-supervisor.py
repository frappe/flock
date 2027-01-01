#!/usr/bin/env python3
"""Own a coturn process and independently watch the CLI expiry supervisor."""
import argparse
from contextlib import ExitStack
import ctypes
import json
import os
from pathlib import Path
import re
import selectors
import signal
import socket
import stat
import subprocess
import sys
import time
import uuid

SCAN_INTERVAL = 50
SCAN_TIMEOUT = 200
SCAN_STALL_TIMEOUT = 1000
REPORT_GAP = 200
STARTUP_TIMEOUT = 2000
CLOSE_TIMEOUT = 150
MAX_LIST_BYTES = 16 * 1024 * 1024
HEARTBEAT = re.compile(rb'([0-9]{1,14}) ([0-9]{1,5})')
PROMPT = b'> '
LOGIN = b'Enter password: \r\n'
TOTAL = re.compile(rb'  Total sessions: ([0-9]{1,5})')
ROW = re.compile(rb'    ([0-9]{1,5})\) id=([0-9]{18}), user <([0-9]{1,12}):([^<>\s]+)>:')
DETAIL = re.compile(rb'      (?:realm: |origin: |started[: ]|expired$|expiring in |client protocol |client addr |relay addr |fingerprints enforced: |mobile: |TLS method: |TLS cipher: |Max throughput: |usage: | rate: |peers:$|    \S)')
STARTED_DETAIL = re.compile(rb'      started(?: [0-9]+ secs ago|: undefined time)$')
MAX_ORIGIN_CONTINUATION_BYTES = 4096


class Unavailable(Exception):
    pass


class StopRequested(Exception):
    pass


def now_ms():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000


def writes_to_journal():
    status = os.fstat(sys.stderr.fileno())
    return os.environ.get('JOURNAL_STREAM') == f'{status.st_dev}:{status.st_ino}'


def report(message, priority=6):
    prefix = f'<{priority}>' if writes_to_journal() else ''
    print(f'{prefix}utc_ms={time.time_ns() // 1_000_000} boot_ms={now_ms()} TURN {message}',
          file=sys.stderr, flush=True)


def remaining(deadline, failure='CLI scan deadline missed'):
    left = deadline - now_ms()
    if left <= 0:
        raise Unavailable(failure)
    return left / 1000


def private_password(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as file:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.getuid():
            raise Unavailable('password file must be a private regular file')
        password = file.read(50).strip()
    if not re.fullmatch(rb'[0-9a-f]{48}', password):
        raise Unavailable('unexpected password file format')
    return password


def receive(sock, marker, deadline):
    data = bytearray()
    while not data.endswith(marker):
        sock.settimeout(remaining(deadline))
        chunk = sock.recv(65536)
        if not chunk or len(data) + len(chunk) > MAX_LIST_BYTES:
            raise Unavailable('incomplete or oversized CLI response')
        data.extend(chunk)
    return bytes(data)


def send(sock, data, deadline):
    sock.settimeout(remaining(deadline))
    sock.sendall(data)


def _parse_row(line, rows):
    row = ROW.fullmatch(line)
    if row:
        ordinal, sid, expiry, _ = row.groups()
        if int(ordinal) != len(rows) + 1 or sid in rows:
            raise Unavailable('duplicate or missing CLI session')
        rows[sid] = int(expiry)
        return False
    if line.startswith(b'      origin: ') and rows:
        return True
    if line and (not rows or not DETAIL.match(line)):
        raise Unavailable('unexpected CLI listing')
    return False


def parse_listing(listing):
    lines = listing[:-len(PROMPT)].split(b'\r\n')
    if len(lines) < 3 or lines[-2:] != [b'', b'']:
        raise Unavailable('malformed CLI listing')
    total = TOTAL.fullmatch(lines[-3])
    rows = {}
    in_origin, origin_bytes = False, 0
    for line in lines[:-3]:
        if in_origin:
            if STARTED_DETAIL.fullmatch(line):
                in_origin, origin_bytes = False, 0
            else:
                origin_bytes += len(line) + 2
                if origin_bytes > MAX_ORIGIN_CONTINUATION_BYTES:
                    raise Unavailable('oversized CLI origin field')
        elif _parse_row(line, rows):
            in_origin, origin_bytes = True, len(line)
    if in_origin or not total or int(total[1]) != len(rows):
        raise Unavailable('incomplete CLI listing')
    return rows


def verify_cli_listener(port, relay_pid=None):
    target, my_uid, inodes = f'0100007F:{port:04X}', os.getuid(), set()
    try:
        lines = Path('/proc/net/tcp').read_text(encoding='ascii').splitlines()[1:]
    except OSError:
        return True
    for parts in (line.split() for line in lines):
        if len(parts) >= 10 and parts[1] == target and parts[3] == '0A':
            if int(parts[7]) != my_uid:
                raise Unavailable('CLI listener owned by different user')
            inodes.add(parts[9])
    if not inodes or relay_pid is None:
        return bool(inodes)
    try:
        entries = list(Path(f'/proc/{relay_pid}/fd').iterdir())
    except OSError:
        raise Unavailable('CLI relay process disappeared') from None
    for entry in entries:
        try:
            link = os.readlink(entry)
        except OSError:
            continue
        if link.startswith('socket:[') and link.endswith(']') and link[8:-1] in inodes:
            return True
    raise Unavailable('CLI listener does not belong to supervised turnserver')


def login(port, password, relay_pid=None):
    retry_until = now_ms() + STARTUP_TIMEOUT
    while True:
        remaining(retry_until, 'CLI startup deadline missed')
        if not verify_cli_listener(port, relay_pid):
            time.sleep(.025)
            continue
        try:
            sock = socket.create_connection(('127.0.0.1', port), timeout=remaining(retry_until, 'CLI startup deadline missed'))
            break
        except ConnectionRefusedError:
            time.sleep(.025)
    try:
        if not verify_cli_listener(port, relay_pid):
            raise Unavailable('CLI listener disappeared before login')
        deadline = now_ms() + SCAN_TIMEOUT
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        receive(sock, LOGIN, deadline)
        send(sock, password + b'\r\n', deadline)
        if receive(sock, PROMPT, deadline) != PROMPT:
            raise Unavailable('unexpected CLI login response')
        return sock
    except BaseException:
        sock.close()
        raise


def supervise(port, password_file, relay_pid=None):
    pending = {}
    last_scan = None
    os.set_blocking(sys.stdout.fileno(), False)
    with login(port, private_password(password_file), relay_pid) as sock:
        while True:
            started = now_ms()
            deadline = started + SCAN_TIMEOUT
            send(sock, b'ps\r\n', deadline)
            rows = parse_listing(receive(sock, PROMPT, deadline))
            listed = now_ms()
            utc_second = time.time_ns() // 1_000_000_000
            pending = {sid: since for sid, since in pending.items() if sid in rows}
            if any(listed - since >= CLOSE_TIMEOUT for since in pending.values()):
                raise Unavailable('cancellation not confirmed')
            expired = [sid for sid, end in rows.items() if end <= utc_second and sid not in pending]
            if expired:
                for sid in expired:
                    send(sock, b'cs ' + sid + b'\r\n', deadline)
                    if receive(sock, PROMPT, deadline) != PROMPT:
                        raise Unavailable('unexpected CLI cancellation response')
                pending.update(dict.fromkeys(expired, listed))
                print(f'expired={len(expired)} listed={len(rows)} list_ms={listed-started} cancel_ms={now_ms()-listed}', file=sys.stderr, flush=True)
            remaining(deadline)
            sent = now_ms()
            os.write(sys.stdout.fileno(), f'{sent} {len(rows)}\n'.encode())
            if last_scan is not None and sent - last_scan >= REPORT_GAP:
                report(f'scanner gap_ms={sent-last_scan} prev={last_scan} sent={sent} cli_ms={sent-started}')
            last_scan = sent
            time.sleep(max(0, started + SCAN_INTERVAL - now_ms()) / 1000)


def child_of(owner):
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != owner:
        os._exit(1)


def identity(pid):
    fields = Path(f'/proc/{pid}/stat').read_text(encoding='ascii').rsplit(') ', 1)[1].split()
    return dict(pid=pid, started=fields[19])


def _drain_heartbeats(fd, tracker):
    oldest = None
    while True:
        try:
            chunk = os.read(fd, 4096)
        except BlockingIOError:
            break
        if not chunk:
            raise Unavailable('supervisor heartbeat closed')
        tracker['buffer'] += chunk
        while b'\n' in tracker['buffer']:
            line, tracker['buffer'] = tracker['buffer'].split(b'\n', 1)
            beat = HEARTBEAT.fullmatch(line)
            if not beat:
                raise Unavailable('invalid supervisor heartbeat')
            sent, sessions = int(beat[1]), int(beat[2])
            if sent > now_ms() or sent < tracker['heartbeat']:
                raise Unavailable(f"invalid supervisor heartbeat time (last={tracker['heartbeat']} sent={sent})")
            if sent >= tracker['deadline']:
                raise Unavailable(f"supervisor sent after deadline (last={tracker['heartbeat']} deadline={tracker['deadline']} sent={sent})")
            if tracker['heartbeat'] >= 0:
                tracker['max_gap'] = max(tracker['max_gap'], sent - tracker['heartbeat'])
            oldest = sent if oldest is None else oldest
            tracker.update(heartbeat=sent, deadline=sent + SCAN_STALL_TIMEOUT, sessions=sessions, scans=tracker['scans'] + 1)
    if len(tracker['buffer']) > 24:
        raise Unavailable('invalid supervisor heartbeat')
    return oldest


def _own_loop(selector, timer, fd, state, tracker):
    health, temp = tracker['health'], tracker['temp']
    while True:
        os.timerfd_settime(timer, flags=os.TFD_TIMER_ABSTIME, initial=tracker['deadline'] / 1000)
        for key, _ in selector.select():
            if key.data == 'timer':
                os.read(timer, 8)
            elif key.data != 'heartbeat':
                raise Unavailable(f'owned {key.data} process exited')
        before = tracker['scans']
        oldest = _drain_heartbeats(fd, tracker)
        observed = now_ms()
        if observed >= tracker['deadline']:
            raise Unavailable(f"supervisor heartbeat timed out (last={tracker['heartbeat']} deadline={tracker['deadline']})")
        if tracker['scans'] != before:
            dispatch = observed - oldest
            tracker['max_dispatch'] = max(tracker['max_dispatch'], dispatch)
            if dispatch >= REPORT_GAP:
                state['dispatchDelay'] = dict(age=dispatch, first=oldest, newest=tracker['heartbeat'], observed=observed)
            state.update(
                heartbeat=tracker['heartbeat'], deadline=tracker['deadline'], scans=tracker['scans'],
                sessions=tracker['sessions'], maxScanGap=tracker['max_gap'], maxDispatchDelay=tracker['max_dispatch'],
            )
            temp.write_text(json.dumps(state), encoding='ascii')
            temp.replace(health)


def own(args):
    health = args.health
    health.unlink(missing_ok=True)
    generation = uuid.uuid4().hex
    temp = health.with_name(f'{health.name}.{generation}.tmp')
    owner, children = os.getpid(), []
    tracker = dict(buffer=b'', heartbeat=-1, deadline=now_ms() + STARTUP_TIMEOUT, scans=0, sessions=0, max_gap=0, max_dispatch=0, health=health, temp=temp)

    def stop(_signum, _frame):
        raise StopRequested

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        private_password(args.password_file)
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind(('127.0.0.1', args.port))
        tracker['deadline'] = now_ms() + STARTUP_TIMEOUT
        relay = subprocess.Popen([args.binary, '-c', args.config], preexec_fn=lambda: child_of(owner))
        children.append(relay)
        supervisor = subprocess.Popen(
            [sys.executable, __file__, 'scan', str(args.port), str(args.password_file), str(relay.pid)],
            stdout=subprocess.PIPE, preexec_fn=lambda: child_of(owner))
        children.append(supervisor)
        os.set_blocking(supervisor.stdout.fileno(), False)
        with selectors.DefaultSelector() as selector, ExitStack() as custody:
            selector.register(supervisor.stdout, selectors.EVENT_READ, 'heartbeat')
            timer = os.timerfd_create(time.CLOCK_BOOTTIME)
            custody.callback(os.close, timer)
            selector.register(timer, selectors.EVENT_READ, 'timer')
            for child, role in ((relay, 'coturn'), (supervisor, 'supervisor')):
                fd = os.pidfd_open(child.pid)
                custody.callback(os.close, fd)
                selector.register(fd, selectors.EVENT_READ, role)
            state = dict(generation=generation, ownerPid=owner, coturnPid=relay.pid, supervisorPid=supervisor.pid,
                         processes=[identity(pid) for pid in (owner, relay.pid, supervisor.pid)])
            _own_loop(selector, timer, supervisor.stdout.fileno(), state, tracker)
    except StopRequested:
        return 0
    finally:
        health.unlink(missing_ok=True)
        temp.unlink(missing_ok=True)
        for child in children:
            child.kill()
        for child in children:
            child.wait()
        report(f"owner summary scans={tracker['scans']} max_scan_gap_ms={tracker['max_gap']} max_dispatch_ms={tracker['max_dispatch']}")


def run(args):
    stopping = False

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    keeper = os.getpid()
    command = [sys.executable, __file__, 'own', str(args.port), str(args.password_file),
               str(args.health), args.binary, args.config]
    backoff = 500
    args.health.unlink(missing_ok=True)
    while not stopping:
        started = now_ms()
        try:
            with subprocess.Popen(command, preexec_fn=lambda: child_of(keeper)) as owner:
                while not stopping and owner.poll() is None:
                    time.sleep(.05)
                if stopping:
                    if owner.poll() is None:
                        owner.terminate()
                        try:
                            owner.wait(timeout=2)
                        except subprocess.TimeoutExpired:
                            owner.kill()
                    return 0
                failure = f'owner exit={owner.returncode}'
        except OSError as error:
            failure = type(error).__name__
        finally:
            args.health.unlink(missing_ok=True)

        if now_ms() - started >= 30_000:
            backoff = 500
        report(f'recovery scheduled ({failure}) retry_ms={backoff}', 3)
        retry_at = now_ms() + backoff
        while not stopping and now_ms() < retry_at:
            time.sleep(min(.05, max(0, retry_at - now_ms()) / 1000))
        backoff = min(backoff * 2, 5000)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('run', 'own', 'scan'))
    parser.add_argument('port', type=int)
    parser.add_argument('password_file', type=Path)
    parser.add_argument('health', type=Path, nargs='?')
    parser.add_argument('binary', nargs='?')
    parser.add_argument('config', nargs='?')
    args = parser.parse_args()
    try:
        if args.mode == 'scan':
            relay_pid = int(str(args.health)) if args.health is not None and str(args.health).isdigit() else None
            supervise(args.port, args.password_file, relay_pid)
        elif args.mode == 'own':
            return own(args)
        else:
            return run(args)
    except Unavailable as error:
        report(f'supervision unavailable: {error}', 3)
    except OSError as error:
        report(f'supervision unavailable: {type(error).__name__}', 3)
    return 1


if __name__ == '__main__':
    sys.exit(main())
