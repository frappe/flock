#!/usr/bin/env python3
"""Summarize every cold-handoff observation, retaining missing audio as failures."""
import json
import math
import sys
from collections import defaultdict
from pathlib import Path
rows=[]
for name in sys.argv[1:]:
    groups=defaultdict(list)
    for line in Path(name).read_text().splitlines():
        if 'GROUP_SWITCH_DIAGNOSTIC ' not in line:
            continue
        d=json.loads(line.split('GROUP_SWITCH_DIAGNOSTIC ',1)[1])
        groups[d['count']].append([s['ms'] for s in d['switches']])
    for size,runs in groups.items():
        values=sorted(v for run in runs for v in run if v is not None)
        maxima=sorted(max(run) for run in runs if all(v is not None for v in run))
        def percentile(vs, p):
            return vs[math.ceil(len(vs)*p)-1] if vs else None
        rows.append(dict(log=name,size=size,runs=len(runs),missing=sum(v is None for run in runs for v in run),
                         receiver_p50=percentile(values,.5),receiver_p95=percentile(values,.95),
                         run_max_p50=percentile(maxima,.5),run_max_p95=percentile(maxima,.95) if len(maxima)==len(runs) else None,
                         run_maxima=[max(run) if all(v is not None for v in run) else None for run in runs],
                         budget_failures=sum(any(v is None or v>=1000 for v in run) for run in runs)))
print(json.dumps(rows,indent=2))
