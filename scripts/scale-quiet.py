#!/usr/bin/env python3
"""Reject known competing suites and pressure; never signal another workload."""
from pathlib import Path
import json
import sys
import os
found=[]
for p in Path('/proc').iterdir():
 if not p.name.isdigit() or int(p.name)==os.getpid():continue
 try:
  args=(p/'cmdline').read_bytes().replace(b'\0',b' ').decode(errors='replace')
  comm=(p/'comm').read_text().strip().lower()
  if not args.startswith(('/bin/bash','bash')) and ((('e2e/meet' in args or 'playwright' in args.lower() or 'vitest' in args.lower()) and ('node' in args or 'chrome' in args)) or 'chrome' in comm or 'chromium' in comm):found.append(dict(pid=p.name,args=args))
 except (FileNotFoundError,PermissionError,ProcessLookupError):pass
psi={k:float(Path('/proc/pressure/'+k).read_text().split('avg10=')[1].split()[0]) for k in ('cpu','memory')}
print(json.dumps(dict(competing=found,pressure=psi,meminfo=Path('/proc/meminfo').read_text(),netdev=Path('/proc/net/dev').read_text(),snmp=Path('/proc/net/snmp').read_text())))
sys.exit(bool(found) or psi['cpu']>5 or psi['memory']>0.1)
