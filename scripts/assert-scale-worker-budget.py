#!/usr/bin/env python3
"""Public load-observation regression: runaway native RSS must not be accepted."""
import json
import sys
from pathlib import Path
values=[]
for line in Path(sys.argv[1]).read_text().splitlines():
 try:r=json.loads(line)
 except ValueError:continue
 if isinstance(r,dict):values.extend(p['rssKiB'] for p in r.get('ownedProcesses',[]) if p['comm'].startswith('mediasoup'))
assert values,'No Worker samples: cannot pass'
print(f'WORKER_PEAK_RSS_KIB={max(values)} REGRESSION_BUDGET_KIB={sys.argv[2]}')
assert max(values)<=int(sys.argv[2]),'Native worker exceeded memory regression budget'
