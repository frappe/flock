#!/usr/bin/env python3
"""Reload only the repo-owned gateway before qualification gates; preserve its env."""
import os
import signal
import subprocess
import time
import json
import urllib.request
from pathlib import Path
root=Path.cwd().resolve()
pid=int(Path('.dev/server.pid').read_text())
assert Path(f'/proc/{pid}/cwd').resolve()==root
assert b'packages/server/dist/index.js' in Path(f'/proc/{pid}/cmdline').read_bytes()
env=dict(item.split('=',1) for item in Path(f'/proc/{pid}/environ').read_bytes().decode().strip('\0').split('\0'))
os.kill(pid,signal.SIGTERM)
for _ in range(100):
    if not Path(f'/proc/{pid}/stat').exists() or Path(f'/proc/{pid}/stat').read_text().split(') ')[1].startswith('Z'): break
    time.sleep(.1)
else: raise RuntimeError('Owned gateway did not stop')
with open('.dev/server-scale-batch1.log','ab',buffering=0) as output:
    child=subprocess.Popen(['node','packages/server/dist/index.js'],env=env,stdin=subprocess.DEVNULL,stdout=output,stderr=output,start_new_session=True)
Path('.dev/server.pid').write_text(str(child.pid)+'\n')
for _ in range(100):
    if child.poll() is not None: raise RuntimeError('Owned gateway exited before readiness')
    try:
        with urllib.request.urlopen('http://127.0.0.1:'+env.get('SERVER_PORT','7880')+'/health',timeout=1) as response:
            health=json.load(response)
        if health.get('status')=='ok' and health.get('workers') and all(w['available'] for w in health['workers']): break
    except (OSError, ValueError): pass
    time.sleep(.1)
else: raise RuntimeError('Owned gateway did not become ready')
print(f'Owned Flock gateway restarted and ready: old={pid} new={child.pid}')
