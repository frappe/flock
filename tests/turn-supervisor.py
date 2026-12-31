"""Exercise the TURN process-owner interface with a local CLI test double."""
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
OWNER = ROOT / 'scripts/turn-session-supervisor.py'
PASSWORD = b'0' * 48


def serve(config):
    directory = Path(config).parent
    (directory / 'relay.pid').write_text(str(os.getpid()))
    with socket.socket() as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(('127.0.0.1', int(Path(config).read_text())))
        listener.listen()
        with listener.accept()[0] as client, client.makefile('rb') as commands:
            client.sendall(b'Enter password: \r\n')
            if commands.readline().strip() != PASSWORD or (directory / 'bad-login').exists():
                client.sendall(b'Enter password: \r\n')
                return
            client.sendall(b'> ')
            for line in commands:
                if line.strip() == b'cs 000000000000000001':
                    (directory / 'cancelled').touch()
                    client.sendall(b'> ')
                    continue
                if (directory / 'slow').exists():
                    time.sleep(2)
                if (directory / 'truncated').exists():
                    client.sendall(b'\r\n  Total sessions: 2\r\n\r\n> ')
                elif line.strip() == b'ps':
                    if (directory / 'expired').exists() and not (directory / 'cancelled').exists():
                        client.sendall(b'    1) id=000000000000000001, user <1:fixture>:\r\n'
                                       b'  Total sessions: 1\r\n\r\n> ')
                    else:
                        client.sendall(b'\r\n  Total sessions: 0\r\n\r\n> ')
                    with (directory / 'scans').open('a') as scans:
                        scans.write(f'{time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000}\n')
                else:
                    raise AssertionError('unexpected command')
        time.sleep(10)


class ProcessOwner(unittest.TestCase):
    def test_catch_up_scans_can_complete_in_the_same_millisecond(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            password = directory / 'password'
            password.touch(mode=0o600)
            password.write_bytes(PASSWORD)
            health = directory / 'health'
            wrapper = directory / 'owner.py'
            wrapper.write_text(f"""
import os, runpy, signal, sys, time

if sys.argv[1] == 'scan':
    owner = os.getppid()
    os.kill(owner, signal.SIGSTOP)
    sent = time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000
    os.write(1, f'{{sent}} 3\\n{{sent}} 4\\n'.encode())
    print(f'queued heartbeats: {{sent}}, {{sent}}', file=sys.stderr, flush=True)
    os.kill(owner, signal.SIGCONT)
    time.sleep(5)
else:
    main = runpy.run_path({str(OWNER)!r})['main']
    main.__globals__['__file__'] = __file__
    sys.exit(main())
""")
            command = [sys.executable, str(wrapper), 'own', '0', str(password),
                       str(health), '/bin/sleep', '5']
            relay = directory / 'relay'
            relay.write_text('#!/bin/sh\nexec sleep 5\n')
            relay.chmod(0o700)
            command[-2] = str(relay)
            with subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True) as owner:
                try:
                    self.wait_for(lambda: health.exists() or owner.poll() is not None)
                    if owner.poll() is not None:
                        self.fail(owner.stderr.read())
                    state = json.loads(health.read_text())
                    print(f'accepted scans={state["scans"]} heartbeat={state["heartbeat"]} '
                          f'deadline={state["deadline"]}', flush=True)
                    self.assertEqual(state['scans'], 2)
                    self.assertEqual(state['sessions'], 4)
                    self.assertEqual(state['deadline'], state['heartbeat'] + 1000)
                finally:
                    if owner.poll() is None:
                        owner.kill()
                        owner.wait()

    def test_owner_reads_only_whole_heartbeats(self):
        for written, accepted in (((b'{sent} ', b'7\n'), True), ((b'{sent}\n',), False), ((b'{sent} x\n',), False), ((b'9' * 25,), False)):
            with self.subTest(written=written), tempfile.TemporaryDirectory() as tmp:
                directory = Path(tmp)
                password = directory / 'password'
                password.touch(mode=0o600)
                password.write_bytes(PASSWORD)
                health = directory / 'health'
                relay = directory / 'relay'
                relay.write_text('#!/bin/sh\nexec sleep 5\n')
                relay.chmod(0o700)
                wrapper = directory / 'owner.py'
                wrapper.write_text(f"""
import os, runpy, sys, time

if sys.argv[1] == 'scan':
    sent = str(time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000).encode()
    for part in {written!r}:
        os.write(1, part.replace(b'{{sent}}', sent))
        time.sleep(.1)
    time.sleep(5)
else:
    main = runpy.run_path({str(OWNER)!r})['main']
    main.__globals__['__file__'] = __file__
    sys.exit(main())
""")
                command = [sys.executable, str(wrapper), 'own', '0', str(password), str(health), str(relay), 'config']
                with subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True) as owner:
                    try:
                        self.wait_for(lambda health=health, owner=owner: health.exists() or owner.poll() is not None)
                        if accepted:
                            self.assertEqual(json.loads(health.read_text())['sessions'], 7)
                        else:
                            self.assertNotEqual(owner.wait(timeout=2), 0)
                            self.assertIn('invalid supervisor heartbeat', owner.stderr.read())
                            self.assertFalse(health.exists())
                    finally:
                        if owner.poll() is None:
                            owner.kill()
                            owner.wait()

    def test_reports_carry_a_priority_only_in_the_journal(self):
        script = f'import runpy; runpy.run_path({str(OWNER)!r})["report"]("failed", 3)'
        for journal in (True, False):
            with self.subTest(journal=journal), tempfile.TemporaryFile() as log:
                status = os.fstat(log.fileno())
                stream = f'{status.st_dev}:{status.st_ino if journal else status.st_ino + 1}'
                subprocess.run([sys.executable, '-c', script], check=True, stderr=log, env=dict(os.environ, JOURNAL_STREAM=stream))
                log.seek(0)
                self.assertRegex(log.read().decode(), r'^<3>utc_ms=' if journal else r'^utc_ms=')

    def test_supervisor_faults_stop_relay_and_invalidate_readiness(self):
        for fault in ('owner-delay', 'scanner-delay', 'queued-stall', 'killed', 'paused', 'bad-login',
                      'slow', 'truncated', 'relay-killed', 'owner-killed'):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as tmp:
                directory = Path(tmp)
                command, health = self.relay_fixture(directory, 'own')
                if fault == 'bad-login':
                    (directory / fault).touch()
                owner = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                try:
                    if fault != 'bad-login':
                        self.wait_for(health.exists)
                        state = json.loads(health.read_text())
                        if fault in ('owner-delay', 'scanner-delay', 'queued-stall'):
                            scanner = state['supervisorPid']
                            delayed = scanner if fault == 'scanner-delay' else owner.pid
                            self.wait_for(lambda health=health, state=state: json.loads(health.read_text())['heartbeat'] > state['heartbeat'])
                            os.kill(delayed, signal.SIGSTOP)
                            began = time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000
                            (directory / 'expired').touch()
                            if fault == 'queued-stall':
                                self.wait_for((directory / 'cancelled').exists)
                                os.kill(scanner, signal.SIGSTOP)
                                last_scan = (directory / 'scans').read_text()
                                time.sleep(1.1)
                                os.kill(scanner, signal.SIGCONT)
                                self.wait_for(lambda directory=directory, last_scan=last_scan: (directory / 'scans').read_text() != last_scan)
                            else:
                                time.sleep(1.1 if fault == 'owner-delay' else .7)
                                if fault == 'owner-delay':
                                    self.assertTrue((directory / 'cancelled').exists())
                            resumed = time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000
                            scans = [int(row) for row in (directory / 'scans').read_text().splitlines()]
                            print(f'{fault}: start={began} resume={resumed} '
                                  f'scans_during_pause={[sent for sent in scans if began <= sent <= resumed]}',
                                  flush=True)
                            try:
                                os.kill(delayed, signal.SIGCONT)
                            except ProcessLookupError:
                                pass
                            if fault != 'queued-stall':
                                self.wait_for(lambda health=health, resumed=resumed: health.exists() and
                                              json.loads(health.read_text())['heartbeat'] > resumed)
                                caught_up = json.loads(health.read_text())
                                if fault == 'owner-delay':
                                    self.assertGreaterEqual(caught_up['maxDispatchDelay'], 1000)
                                    self.assertLess(caught_up['maxScanGap'], 500)
                                print(f'{fault}: scan_gap={caught_up["maxScanGap"]} '
                                      f'dispatch_delay={caught_up["maxDispatchDelay"]}', flush=True)
                                self.assertTrue((directory / 'cancelled').exists())
                                self.assertTrue(self.running(state['coturnPid']))
                                owner.terminate()
                                self.assertEqual(owner.wait(timeout=2), 0)
                                continue
                        elif fault in ('killed', 'paused'):
                            os.kill(state['supervisorPid'], signal.SIGSTOP if fault == 'paused' else signal.SIGKILL)
                        elif fault == 'relay-killed':
                            os.kill(state['coturnPid'], signal.SIGKILL)
                        elif fault == 'owner-killed':
                            owner.kill()
                        else:
                            (directory / fault).touch()
                    self.assertNotEqual(owner.wait(timeout=2), 0)
                    if fault != 'owner-killed':
                        self.assertFalse(health.exists())
                    relay_pid = int((directory / 'relay.pid').read_text())
                    self.wait_for(lambda relay_pid=relay_pid: not self.running(relay_pid))
                    if fault == 'owner-killed':
                        self.wait_for(lambda state=state: not self.running(state['supervisorPid']))
                    if fault in ('killed', 'paused', 'relay-killed', 'owner-killed'):
                        owner = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                        def recovered(health=health, state=state):
                            if not health.exists():
                                return False
                            try:
                                return json.loads(health.read_text())['generation'] != state['generation']
                            except FileNotFoundError:
                                return False
                        self.wait_for(recovered, timeout=6)
                        owner.terminate()
                        self.assertEqual(owner.wait(timeout=2), 0)
                        self.assertFalse(health.exists())
                finally:
                    if owner.poll() is None:
                        owner.kill()
                        owner.wait()

    def test_recovery_starts_fresh_relay_and_scanner_after_owner_loss(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            command, health = self.relay_fixture(directory, 'run')
            with subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True) as keeper:
                try:
                    self.wait_for(lambda: health.exists() or keeper.poll() is not None)
                    if keeper.poll() is not None:
                        self.fail(keeper.stderr.read())
                    previous = json.loads(health.read_text())
                    for role in ('ownerPid', 'supervisorPid', 'coturnPid'):
                        os.kill(previous[role], signal.SIGKILL)

                        def recovered(previous=previous):
                            try:
                                return json.loads(health.read_text())['generation'] != previous['generation']
                            except FileNotFoundError:
                                return False

                        self.wait_for(recovered, timeout=6)
                        state = json.loads(health.read_text())
                        for process in ('ownerPid', 'supervisorPid', 'coturnPid'):
                            self.assertNotEqual(state[process], previous[process])
                            self.assertFalse(self.running(previous[process]))
                            self.assertTrue(self.running(state[process]))
                        print(f'killed {role}: generation {previous["generation"]} -> {state["generation"]}', flush=True)
                        previous = state
                    keeper.terminate()
                    self.assertEqual(keeper.wait(timeout=2), 0)
                    self.assertFalse(health.exists())
                    for role in ('ownerPid', 'supervisorPid', 'coturnPid'):
                        self.assertFalse(self.running(previous[role]))
                finally:
                    if keeper.poll() is None:
                        keeper.terminate()
                        keeper.wait(timeout=5)

    @staticmethod
    def relay_fixture(directory, mode):
        with socket.socket() as reserved:
            reserved.bind(('127.0.0.1', 0))
            port = reserved.getsockname()[1]
        config = directory / 'config'
        config.write_text(str(port))
        password = directory / 'password'
        password.touch(mode=0o600)
        password.write_bytes(PASSWORD)
        health = directory / 'health'
        executable = directory / 'fake-relay'
        executable.write_text(f'#!{sys.executable}\nimport runpy\nrunpy.run_path({str(Path(__file__).resolve())!r}, run_name="fixture")["serve"](__import__("sys").argv[2])\n')
        executable.chmod(0o700)
        return [sys.executable, str(OWNER), mode, str(port), str(password), str(health), str(executable), str(config)], health

    @staticmethod
    def running(pid):
        try:
            return (Path('/proc') / str(pid) / 'stat').read_text().rsplit(') ', 1)[1][0] != 'Z'
        except (FileNotFoundError, ProcessLookupError):
            return False

    def wait_for(self, condition, timeout=2):
        limit = time.monotonic() + timeout
        while not condition():
            if time.monotonic() >= limit:
                self.fail('process-owner state did not converge')
            time.sleep(.01)


if __name__ == '__main__':
    unittest.main()
