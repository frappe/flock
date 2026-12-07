#!/usr/bin/env python3
"""Read-only final ownership audit; never signal a discovered process."""
from pathlib import Path
import json
import subprocess
import os
root=Path.cwd();server=int((root/'.dev/server.pid').read_text());expected=int(os.environ.get('FLOCK_WORKERS','3'))
owned=[]
for proc in Path('/proc').iterdir():
 if not proc.name.isdigit():continue
 try:
  args=(proc/'cmdline').read_bytes().replace(b'\0',b' ').decode(errors='replace')
  if args.startswith(str(root/'node_modules/mediasoup/worker/out/Release/mediasoup-worker')):
   stat=(proc/'stat').read_text().split(') ',1)[1].split();owned.append(dict(pid=int(proc.name),parent=int(stat[1]),state=stat[0],start=stat[19]))
 except (FileNotFoundError,ProcessLookupError,PermissionError):pass
print('FLOCK_NATIVE_WORKERS',json.dumps(owned))
assert len(owned)==expected and all(p['parent']==server and p['state']!='Z' for p in owned),'Unexpected owned native Worker'
listeners=subprocess.check_output(['ss','-lntup'],text=True)
for line in listeners.splitlines():
 cols=line.split()
 if len(cols)<5:continue
 try:port=int(cols[4].rsplit(':',1)[1])
 except (ValueError,IndexError):continue
 if port in range(7850,7880) or port in (7892,7893,7898,7899) or 50090<=port<=50199 or 51000<=port<=51999:raise AssertionError('Owned probe listener remains: '+line)
print('NO_OWNED_PROBE_LISTENERS')
for script in ('scripts/dev.sh','scripts/central-local.sh'):
 result=subprocess.run(['./'+script,'status'],text=True,capture_output=True);print(result.stdout,end='');assert result.returncode==0,(script,result.stderr)
print('DEV_STACK_AND_LOCAL_CENTRAL_RUNNING')
print('UTC',subprocess.check_output(['date','-u','+%Y-%m-%dT%H:%M:%SZ'],text=True).strip())
print('HEAD',subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip())
print('BRANCH_ELAPSED_SECONDS',int(__import__('time').time()-__import__('datetime').datetime(2026,11,7,16,42,51,tzinfo=__import__('datetime').timezone.utc).timestamp()))
