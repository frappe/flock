#!/usr/bin/env python3
"""Project raw gate results without concealing incomplete or failed commands."""
from pathlib import Path
import json
import re
import sys
root=Path(sys.argv[1]);expected=['control','build','packages','node-1','node-2','chromium-1','chromium-2','firefox-1','firefox-2','crash']
rows=[]
ansi=re.compile(r'\x1b\[[0-9;]*m')
for name in expected:
 p=root/(name+'.log')
 if not p.exists():rows.append(dict(name=name,status='not run'));continue
 lines=ansi.sub('',p.read_text(errors='replace')).splitlines();meta={}
 for line in lines:
  if any(line.startswith(k+'=') for k in ('HOST','SHA','COMMAND','EXIT')):
   key,value=line.split('=',1);meta[key]=value
 pattern = re.compile(r'^# (tests|pass|fail|cancelled|skipped|duration_ms) |\b\d+ (passed|failed|skipped)\b|^not ok |^\s+not ok |failureType:|error:|^\s+[✘' + '\u00d7' + r'].*')
 results=[line for line in lines if pattern.search(line)]
 rows.append(dict(name=name,artifact=str(p),status='pass' if meta.get('EXIT')=='0' else 'failed' if 'EXIT'in meta else 'incomplete',meta=meta,rawResultLines=results))
report=dict(allPassed=all(r['status']=='pass' for r in rows),unchangedSHA=len({r['meta'].get('SHA')for r in rows if 'meta'in r})==1,commands=rows)
(root/'results.json').write_text(json.dumps(report,indent=2)+'\n')
text=['# Final sequential gate results','',f'All passed: **{report["allPassed"]}**. One unchanged HEAD: **{report["unchangedSHA"]}**.','']
for row in rows:
 text += ['## '+row['name'], '', '**'+row['status']+'**', '']
 if 'meta'in row:
  text += ['```text']+[k+'='+v for k,v in row['meta'].items()]+row['rawResultLines']+['```','',f'Raw artifact: [{Path(row["artifact"]).name}]({Path(row["artifact"]).name})','']
(root/'results.md').write_text('\n'.join(text))
print(json.dumps(dict(allPassed=report['allPassed'],unchangedSHA=report['unchangedSHA'],statuses=[(r['name'],r['status'])for r in rows])))
