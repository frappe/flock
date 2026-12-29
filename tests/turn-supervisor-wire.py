"""Qualify supervisor and owned coturn on unused loopback ports."""
import argparse
from contextlib import contextmanager
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import runpy
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time

ROOT = Path.cwd()
PORT, TLS, CLI = 23478, 25349, 25766
BINARY = Path(os.environ.get('TURN_TEST_BINARY', ROOT / '.dev/turn/bin/turnserver')).resolve()


def wait_for(test, child, seconds=2):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if test(): return
        if child.poll() is not None: break
        time.sleep(.015)
    if not test():
        raise AssertionError('owned relay did not reach expected state')


def port_free(port):
    try:
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
            sock.bind(('127.0.0.1',port))
    except OSError:
        return False
    return True


def write_private(path, data):
    path.write_text(data)
    path.chmod(0o600)


@contextmanager
def server(tmp, fault=None, output=256, mode='own', peer='127.0.0.1'):
    health = tmp/'health'
    health.unlink(missing_ok=True)
    password = tmp/'cli'
    config = tmp/'turn.conf'
    secret = (tmp/'rest').read_text().strip()
    pw = secrets.token_hex(24)
    write_private(password, (secrets.token_hex(24) if fault=='login' else pw)+'\n')
    lines = [
        'listening-ip=127.0.0.1',f'relay-ip={IPv4Address(peer)}',f'listening-port={PORT}',f'tls-listening-port={TLS}',
        'min-port=55200','max-port=55499','realm=flock-qualification','fingerprint','use-auth-secret',
        f'static-auth-secret={secret}',f'cert={tmp}/cert',f'pkey={tmp}/key','no-multicast-peers','no-tcp-relay',
        'user-quota=8','total-quota=224','relay-threads=2','log-file=stdout','simple-log',
        f'pidfile={tmp}/turn.pid','allow-loopback-peers','allowed-peer-ip=127.0.0.1','denied-peer-ip=0.0.0.0-255.255.255.255',
        'cli','cli-ip=127.0.0.1',f'cli-port={CLI}',f'cli-password={pw}',
        f'cli-max-output-sessions={output}','max-allocate-lifetime=300',
    ]
    if peer != '127.0.0.1':
        lines.append(f'allowed-peer-ip={IPv4Address(peer)}')
    write_private(config, '\n'.join(lines)+'\n')
    for port in (PORT,TLS,CLI):
        assert port_free(port),'qualification port is in use'
    command = ['python3','scripts/turn-session-supervisor.py',mode,str(CLI),str(password),str(health),str(BINARY),str(config)]
    logpath = tmp/'private.log'
    with logpath.open('w') as log, subprocess.Popen(command,stdout=log,stderr=subprocess.STDOUT) as owner:
        try:
            if fault!='login':
                wait_for(health.exists,owner,3)
            yield owner,health
        finally:
            if owner.poll() is None:owner.terminate()
            owner.wait(timeout=3)
            for line in logpath.read_text(errors='replace').splitlines():
                if line.startswith('expired=') or (' TURN ' in line and line.startswith('utc_ms=')):
                    print(line,flush=True)


def faults(tmp, wire):
    allocate = wire['Allocation']
    for fault in ('brief-deschedule','killed','paused','slow','capped','coturn-killed','owner-killed','login'):
        limit=1 if fault=='capped' else 256
        allocation=other=None
        with server(tmp, fault, limit) as (owner,health):
            try:
                if fault!='login':
                    state = json.loads(health.read_text())
                    allocation = allocate('udp',int(time.time())+20,'fault')
                    assert allocation.round_trip()
                at = time.monotonic()
                if fault=='killed':
                    os.kill(state['supervisorPid'],signal.SIGKILL)
                elif fault in ('paused','brief-deschedule'):
                    if fault=='brief-deschedule':
                        before=json.loads(health.read_text())['heartbeat']
                        wait_for(lambda before=before, health=health: json.loads(health.read_text())['heartbeat'] != before, owner)
                    os.kill(state['supervisorPid'],signal.SIGSTOP)
                    if fault=='brief-deschedule':
                        time.sleep(.13)
                        os.kill(state['supervisorPid'],signal.SIGCONT)
                        assert allocation.round_trip()
                        time.sleep(.15)
                        assert owner.poll() is None and health.exists()
                        print('brief-deschedule: relay survived a 130ms scanner pause',flush=True)
                        continue
                elif fault=='slow':
                    os.kill(state['coturnPid'],signal.SIGSTOP)
                elif fault=='capped':
                    other=allocate('tcp',int(time.time())+20,'fault-extra')
                elif fault=='coturn-killed':
                    os.kill(state['coturnPid'],signal.SIGKILL)
                elif fault=='owner-killed':
                    owner.kill()
                rc=owner.wait(timeout=2)
                elapsed=time.monotonic()-at
                assert rc!=0
                if fault not in ('login','owner-killed'):
                    assert elapsed < (1.25 if fault == 'paused' else .65) and not health.exists(), (fault,elapsed)
                if allocation:
                    end=time.monotonic()+.15
                    while time.monotonic()<end:
                        assert not allocation.round_trip(), (fault,'relay data after shutdown')
                print(f'{fault}: owner exit={rc} fault_to_exit_ms={round(elapsed*1000)}',flush=True)
            finally:
                for a in (allocation,other):
                    a and a.close()
        with server(tmp) as (_replacement, health):
            if fault!='login':
                assert json.loads(health.read_text())['generation']!=state['generation']
            recovered=allocate('udp',int(time.time())+20,'recovery')
            try:
                assert recovered.round_trip()
            finally:
                recovered.close()
            print(f'{fault}: replacement relays traffic',flush=True)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('case',choices=('wire','load','faults','gateway'))
    parser.add_argument('--seconds', type=int, default=0, help='duration before the gateway fault check')
    parser.add_argument('--browser', choices=('chromium','firefox'), help='run the gateway outage with real SDK media')
    args = parser.parse_args()
    if args.browser and args.case != 'gateway':
        parser.error('--browser requires the gateway case')
    case = args.case
    with tempfile.TemporaryDirectory(prefix='flock-stock-native-',dir=os.environ.get('TURN_TEST_TMPDIR','/dev/shm')) as directory:
        tmp=Path(directory)
        os.environ.update(TURN_PORT=str(PORT),TURN_TLS_PORT=str(TLS),TURN_SECRET_FILE=str(tmp/'rest'))
        write_private(tmp/'rest',secrets.token_hex(32))
        subprocess.run([BINARY.parent/'openssl','req','-config','/dev/null','-x509','-newkey','rsa:2048','-nodes','-days','1',
                        '-subj','/CN=localhost','-keyout',tmp/'key','-out',tmp/'cert'],check=True,
                        stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        wire=runpy.run_path('tests/authority-turn.py')
        if case=='faults':
            faults(tmp,wire)
        else:
            peer = os.environ.get('RTC_ANNOUNCED_IP','127.0.0.1') if args.browser else '127.0.0.1'
            with server(tmp, mode='run' if case == 'gateway' else 'own', peer=peer) as (owner, health):
                if case=='wire':
                    wire['wire']()
                elif case=='load':
                    wire['load'](100)
                else:
                    env = dict(os.environ, TURN_HEALTH_FILE=str(health), FLOCK_DATA_DIR=str(tmp),
                               CONTROL_URL=os.environ.get('CONTROL_URL','http://127.0.0.1:8020'),
                               TURN_URLS=f'turn:127.0.0.1:{PORT}?transport=udp')
                    if args.browser:
                        gateway_health = tmp/'gateway-health'
                        gateway_health.symlink_to(health)
                        env.update(TURN_HEALTH_FILE=str(gateway_health), TURN_TEST_LAUNCHER_PID=str(owner.pid))
                        subprocess.run(['node','--import','tsx','tests/fixtures/turn-outage-browser.mts',
                                        args.browser], env=env, check=True)
                        return
                    allocation = wire['Allocation']('udp', int(time.time()) + 60, 'before')
                    try:
                        assert allocation.round_trip()
                        state = json.loads(health.read_text())
                        subprocess.run(['node', '--import', 'tsx', 'tests/fixtures/turn-fault-gateway.mts',
                                        str(args.seconds)], env=env, check=True)
                        after = json.loads(health.read_text())
                        assert state['generation'] != after['generation']
                        if not args.seconds:
                            assert not allocation.round_trip(), 'old allocation relayed after recovery'
                            print('old allocation no longer relays', flush=True)
                        fresh = wire['Allocation']('udp', int(time.time()) + 30, 'after')
                        try:
                            assert fresh.round_trip()
                        finally:
                            fresh.close()
                        print('fresh allocation relays', flush=True)
                    finally:
                        allocation.close()
    if case=='wire':
        subprocess.run([sys.executable, ROOT/'tests/turn-relay-wire.py'], check=True)



if __name__=='__main__':
    main()
