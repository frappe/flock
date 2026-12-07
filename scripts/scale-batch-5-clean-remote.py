#!/usr/bin/env python3
"""Remote stdin program: remove only one path/container proven owned by a row."""
import json
import os
import resource
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
work=Path(sys.argv[1]);sha=sys.argv[2]
assert work.parent==Path('/tmp') and work.name.startswith('flock-batch5.') and not work.is_symlink()
marker=work/'.flock-batch5-source'
name=work.name
def command(args):
    return subprocess.run(args,text=True,capture_output=True)
inspection=command(['docker','inspect',name]);owned_container=None
if inspection.returncode==0:owned_container=json.loads(inspection.stdout)[0]
if not work.exists() and owned_container is None:
    print('REMOTE_ROW_ALREADY_CLEAN',str(work));raise SystemExit(0)
if work.exists():assert marker.read_text().strip()==sha,'Owned row source does not match'
if owned_container:
    labels=owned_container['Config'].get('Labels') or {}
    assert owned_container['Name']=='/'+name
    assert any(m['Source']==str(work) and m['Destination']=='/work' for m in owned_container['Mounts'])
    if not work.exists():assert labels.get('flock.batch5.source')==sha and labels.get('flock.batch5.work')==str(work)
image=owned_container['Config']['Image'] if owned_container else 'mcr.microsoft.com/playwright@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d'
clients=[]
for proc in Path('/proc').iterdir():
    if not proc.name.isdigit():continue
    try:
        argv=(proc/'cmdline').read_bytes().split(b'\0')
        if argv[0]==str(work/'receivers').encode():clients.append(int(proc.name))
    except OSError:pass
for pid in clients:
    try:os.kill(pid,signal.SIGTERM)
    except ProcessLookupError:pass
until=time.monotonic()+2
while time.monotonic()<until and any(Path('/proc',str(pid)).exists() for pid in clients):time.sleep(.02)
for pid in clients:
    try:
        if Path('/proc',str(pid),'cmdline').read_bytes().split(b'\0')[0]==str(work/'receivers').encode():os.kill(pid,signal.SIGKILL)
    except OSError:pass
artifacts={}
for filename in ('receivers.jsonl','receivers.stderr'):
    try:artifacts[filename]=(work/filename).read_text()
    except FileNotFoundError:pass
logs=command(['docker','logs',name]).stdout if owned_container else ''
removed=command(['docker','rm','-f',name]) if owned_container else None
if removed is not None and removed.returncode:assert command(['docker','inspect',name]).returncode!=0,removed.stderr
remove_image=(work/'.flock-batch5-owned-image').exists() or '--owned-image' in sys.argv[3:] or bool(owned_container and (owned_container['Config'].get('Labels') or {}).get('flock.batch5.image-owned')=='1')
image_result=command(['docker','image','rm',image]) if remove_image else None
if work.exists():
    assert marker.read_text().strip()==sha
    shutil.rmtree(work)
assert not work.exists()
print(json.dumps({'remoteOwnedCleanup':str(work),'source':sha,'nativeClientsStopped':clients,'containerRemoved':bool(owned_container),'imageRemovalExit':image_result.returncode if image_result else None,'nofile':resource.getrlimit(resource.RLIMIT_NOFILE)[0]}))
for filename,content in artifacts.items():
    print('RECOVERED_ROW_ARTIFACT',filename)
    print(content,end='' if content.endswith('\n') else '\n')
if logs:print(logs,end='' if logs.endswith('\n') else '\n')
print(command(['sysctl','net.core.rmem_max','net.core.wmem_max']).stdout,end='')
print('REMOTE_OWNED_ROW_CLEAN')
