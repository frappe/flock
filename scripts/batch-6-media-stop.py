import os
import time
import signal
from pathlib import Path
pids=[]
for p in Path('/proc').iterdir():
 if not p.name.isdigit():continue
 try:
  args=(p/'cmdline').read_bytes().split(b'\0')
  if b'tests/load/batch-6-host.ts' in args and args[0].endswith(b'node'):pids.append(int(p.name))
 except (FileNotFoundError,PermissionError):pass
for pid in pids:os.kill(pid,signal.SIGTERM)
for _ in range(200):
 alive=[]
 for pid in pids:
  try:os.kill(pid,0);alive.append(pid)
  except ProcessLookupError:pass
 if not alive:break
 time.sleep(.1)
else:raise SystemExit('Gateway did not close within 20 seconds; inspect owned runtime')
print('OWNED_GATEWAYS_STOPPED',pids)
