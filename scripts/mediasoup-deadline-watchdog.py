#!/usr/bin/env python3
"""Fail closed when the gateway misses a media deadline or heartbeat."""
import json
import os
import selectors
import signal
import sys
import time

gateway = int(sys.argv[1])
heartbeat_ms = int(sys.argv[2])
timer = os.timerfd_create(time.CLOCK_BOOTTIME)
workers = {}  # PID -> (pidfd, earliest pending deadline in boottime ms)
buffer = b''
outbox = bytearray()
stdout_fd = sys.stdout.fileno()
stdout_registered = False
MAX_OUTBOX_BYTES = 4 * 1024 * 1024
heartbeat = None


class OutboxOverflowError(Exception):
    pass


def now_ms():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000


def flush_outbox():
    global stdout_registered
    while outbox:
        try:
            n = os.write(stdout_fd, outbox)
            if n <= 0:
                break
            del outbox[:n]
        except BlockingIOError:
            break
        except BrokenPipeError:
            raise EOFError from None
    if outbox and not stdout_registered:
        selector.register(stdout_fd, selectors.EVENT_WRITE, 'stdout')
        stdout_registered = True
    elif not outbox and stdout_registered:
        selector.unregister(stdout_fd)
        stdout_registered = False


def reply(message):
    # A stopped or dead gateway must not block supervision.
    payload = (json.dumps(message) + '\n').encode()
    if len(outbox) + len(payload) > MAX_OUTBOX_BYTES:
        raise OutboxOverflowError('Watchdog stdout outbox overflow')
    outbox.extend(payload)
    flush_outbox()


def remove(pid, *, kill=False):
    fd, _ = workers.pop(pid)
    if kill:
        try:
            signal.pidfd_send_signal(fd, signal.SIGKILL)
        except ProcessLookupError:
            pass
    selector.unregister(fd)
    os.close(fd)


def expire(now):
    late = heartbeat is not None and heartbeat + heartbeat_ms <= now
    for pid, (_, deadline) in list(workers.items()):
        if deadline is not None and (late or deadline <= now):
            remove(pid, kill=True)
            try:
                reason = 'heartbeat' if late else 'deadline'
                os.write(sys.stderr.fileno(), (f'Media authority {reason} missed, Worker {pid} stopped '
                                               f'at {now} ms (heartbeat={heartbeat}, deadline={deadline})\n').encode())
            except OSError:
                pass


def accept(message):
    global heartbeat
    sent = message['sentAt']
    if sent > now_ms() or (heartbeat is not None and sent < heartbeat):
        raise ValueError('Invalid gateway boottime')
    # Check for a gap before accepting this message. Processing a timely
    # queued message late is different from sending it after a missed bound.
    expire(sent)
    if 'id' not in message:
        heartbeat = sent
        return
    pid = message['pid']
    try:
        if 'started' in message:
            fd = os.pidfd_open(pid)
            try:
                with open(f'/proc/{pid}/stat', encoding='ascii') as stat:
                    fields = stat.read().rsplit(') ', 1)[1].split()
                if (int(fields[1]) != gateway or os.getppid() != gateway
                        or fields[19] != message['started'] or pid in workers):
                    raise ValueError('Unexpected mediasoup Worker identity')
                selector.register(fd, selectors.EVENT_READ, pid)
                workers[pid] = (fd, None)
            except BaseException:
                os.close(fd)
                raise
        else:
            fd, _ = workers[pid]
            deadline = message['deadline']
            if deadline is not None and (deadline <= sent or heartbeat is None
                                         or heartbeat + heartbeat_ms <= sent):
                raise ValueError('flock_deadline_expired')
            workers[pid] = (fd, deadline)
    except (KeyError, FileNotFoundError, ProcessLookupError, ValueError):
        reply({'id': message['id'], 'error': 'flock_deadline_expired'})
    else:
        reply({'id': message['id']})


with selectors.DefaultSelector() as selector:
    selector.register(timer, selectors.EVENT_READ, 'timer')
    selector.register(sys.stdin, selectors.EVENT_READ, 'gateway')
    os.set_blocking(sys.stdin.fileno(), False)
    os.set_blocking(sys.stdout.fileno(), False)
    os.set_blocking(sys.stderr.fileno(), False)
    try:
        reply({'id': 0})
        while True:
            bounds = [deadline for _, deadline in workers.values() if deadline is not None]
            if bounds and heartbeat is not None:
                bounds.append(heartbeat + heartbeat_ms)
            os.timerfd_settime(timer, flags=os.TFD_TIMER_ABSTIME,
                               initial=min(bounds, default=0) / 1000)
            for key, _ in selector.select():
                if key.data == 'timer':
                    os.read(timer, 8)
                elif key.data == 'stdout':
                    flush_outbox()
                elif key.data != 'gateway' and key.data in workers:
                    remove(key.data)
            # Drain queued heartbeats and close confirmations before checking
            # the current time. The supervisor itself can be scheduled late.
            while True:
                try:
                    data = os.read(sys.stdin.fileno(), 65536)
                except BlockingIOError:
                    break
                if not data:
                    raise EOFError
                buffer += data
                while b'\n' in buffer:
                    row, buffer = buffer.split(b'\n', 1)
                    accept(json.loads(row))
            expire(now_ms())
    except EOFError:
        pass
    except OutboxOverflowError as exc:
        try:
            os.write(sys.stderr.fileno(), (f'Media authority watchdog error: {exc}; failing closed\n').encode())
        except OSError:
            pass
        sys.exit(2)
    finally:
        for pid in list(workers):
            remove(pid, kill=True)
        os.close(timer)
