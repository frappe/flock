#!/usr/bin/env python3
"""Extract recorded repair spans without inferring missing historical timings."""
import argparse
import json
import re
import subprocess
from itertools import pairwise
from pathlib import Path

p=argparse.ArgumentParser()
p.add_argument('logs',nargs='+',type=Path)
p.add_argument('--out',type=Path,required=True)
a=p.parse_args()
rows=[]
ansi=re.compile(r'\x1b\[[0-9;]*m')
for path in a.logs:
    lines=ansi.sub('',path.read_text()).splitlines()
    meta={}
    for line in lines:
        if re.match(r'^(HOST|SHA|COMMAND|EXIT)=',line):
            k,v=line.split('=',1);meta[k]=v
    for number,line in enumerate(lines,1):
        if not line.startswith(('SENDER_PHASE_PROOF ','RECEIVE_PHASE_PROOF ')):continue
        d=json.loads(line.split(' ',1)[1])
        direction='send' if line.startswith('SENDER') else 'receive'
        events=d['recovery']
        start=d['start'];end=start+d['repairMs']
        phases=[v for v in d.get('phases',[]) if start<=v['at']<=v['endedAt']<=end]
        actions=[dict(action=e['action'],at=e['at'],offsetMs=e['at']-start) for e in events if start<=e['at']<=end]
        spans=[]
        previous=start
        for e in actions:
            spans.append(dict(phase='detection' if previous==start else actions[len(spans)-1]['action']+' → '+e['action'],ms=e['at']-previous))
            previous=e['at']
        if actions:spans.append(dict(phase=actions[-1]['action']+' → observed decode',ms=end-previous))
        row=dict(log=str(path),line=number,**meta,direction=direction,scenario=d.get('scenario',d.get('mode')),start=start,observedDecodeAt=end,totalMs=d['repairMs'],actions=actions,spans=spans,work=phases)
        rows.append(row)
    if any(line.startswith(('SENDER_PHASE_PROOF ','RECEIVE_PHASE_PROOF ')) for line in lines):continue
    if 'video Consumer exhaustion' in '\n'.join(lines):
        failure=re.search(r'Expected: < 9000\s+Received:\s+(\d+)','\n'.join(lines))
        if failure:
            for line in lines:
                if not line.startswith('{"version":1'):continue
                d=json.loads(line);events=d.get('recovery',[])
                if not any(e['action']=='replace_recv_transport' for e in events):continue
                spans=[dict(phase='detection',ms=None)]
                spans += [dict(phase=x['action']+' → '+y['action'],ms=y['at']-x['at']) for x,y in pairwise(events)]
                spans += [dict(phase='replace_recv_transport → observed decode',ms=None)]
                rows.append(dict(log=str(path),**meta,direction='receive',scenario='historical failed gate',start=None,observedDecodeAt=None,totalMs=int(failure[1]),actions=events,spans=spans,work=[]))
                break

report=dict(reportHead=subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip(),profile='8 CPUs / 32 GB',measurements=rows)
a.out.with_suffix('.json').write_text(json.dumps(report,indent=2)+'\n')
md=['# Batch 6a recovery phase observations','',
    'All inputs here are 8 CPUs / 32 GB observations. Each source log retains its exact command, SHA and exit. Instrumented focused runs can have dirty patches on the recorded parent SHA; the final gate uses one unchanged implementation commit. A failed run remains failed.','',
    'Detection and intervals below are wall-clock observations. Work spans can overlap; do not sum them as independent elapsed time. The final interval includes transport work, first-frame delivery and the conservative one-second observation windows. Unknown historical timestamps remain unknown.','']
for i,r in enumerate(rows,1):
    md += [f'## {i}. {r["direction"]} / {r["scenario"]} / {r["totalMs"]} ms','',f'Raw log: `{r["log"]}`'+(f', result line {r["line"]}.' if 'line' in r else '.'),'','```text']
    md += [k+'='+r.get(k,'MISSING').rstrip() for k in ('HOST','SHA','COMMAND','EXIT')]+['```','', '| Phase interval | ms |','|---|---:|']
    md += ['| '+v['phase']+' | '+(str(v['ms']) if v['ms'] is not None else 'not recorded')+' |' for v in r['spans']]
    md += ['| total | '+str(r['totalMs'])+' |','', 'Absolute action timestamps: `'+json.dumps(r['actions'],separators=(',',':'))+'`.','', '| Recorded work | Start from fault (ms) | Duration (ms) |','|---|---:|---:|']
    md += [f"| {v['phase']} | {v['at']-r['start']} | {v['ms']} |" for v in r['work'] if v['phase'] not in ('sample','native_stats','signal:mediaEvidence','signal:mediaInventory')]
    if not r['work']:md += ['| not recorded | — | — |']
    md += ['']
a.out.with_suffix('.md').write_text('\n'.join(md))
for r in rows:print('RECOVERY_PHASE_SUMMARY',json.dumps({k:r[k] for k in ('log','direction','scenario','totalMs','spans')}))
