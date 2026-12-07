#!/usr/bin/env python3
"""Cross-check every requested receiver and expose one actual join's stage timings."""
import json
import re
import sys
import collections
from pathlib import Path
from scale_records import read_records
for name in sys.argv[1:]:
 text=Path(name).read_text();records,recovery,_=read_records(text)
 pubs,n=map(int,re.search(r'-p(\d+)-n(\d+)',name).groups())
 paths=[r for r in records if 'packets' in r and 'receiver' in r];joins=[r for r in records if 'timings' in r and 'receiver' in r]
 by=collections.defaultdict(list)
 for p in paths:by[p['receiver']].append(p)
 def healthy(p):
  return p['holdPackets']>=2 and p['timestampChanges']>0 and p['payloadChanges']>0 and (p['kind']!='video' or (p['holdFrames']>=2 and p['keyframes']>0))
 full=sum(len(v)==pubs*2 and all(healthy(p) for p in v) for v in by.values())
 connected=sum(len(v)==pubs*2 and all(p.get('connectionState')=='connected' for p in v) for v in by.values())
 stateCounts=collections.Counter('|'.join(sorted({p.get('connectionState','unobserved') for p in v})) for v in by.values())
 errors=collections.Counter(r['error'] for r in records if 'receiver'in r and 'error'in r)
 example=None
 if joins:
  j=sorted(joins,key=lambda j:j['timings']['readyMs'])[int(len(joins)*.95)]
  example={k:j.get(k) for k in ('receiver','timings','serverTiming','wire')}
  example['socketAndMediaRemainderMs']=j['timings']['readyMs']-j['timings']['grantMs']-j['timings']['joinReplyMs']
  example['firstRtp']=[dict(kind=p['kind'],producer=p['producer'],firstMs=p['firstMs'] if p['packets'] else None) for p in by.get(j['receiver'],[])]
 feedback={rx:max(p.get('twccFeedbackEmitted',0) for p in v) for rx,v in by.items()}
 quiet=next((r for r in records if 'competing'in r),None)
 meta={field:re.findall('^'+field+'=(.*)$',text,re.M) for field in ('HOST','SHA','COMMAND','EXIT')}
 result=next((r for r in records if 'requested'in r and 'failures'in r),None)
 if result:
  assert len(paths)==result['paths'],f'Cannot attest all paths in {name}'
  assert len(joins)+sum(errors.values())==result['requested'],f'Cannot attest all attempts in {name}'
 print(json.dumps(dict(logRecovery=recovery,artifact=name,publishers=pubs,requested=n,joined=len(joins),observedPaths=len(paths),expectedAdmittedPaths=len(joins)*pubs*2,pathsWithHoldPackets=sum(p['holdPackets']>=2 for p in paths),receiversAllPathsAdvancing=full,receiversConnected=connected,receiverConnectionStates=stateCounts,errors=errors,quiet=quiet and dict(competing=quiet['competing'],pressure=quiet['pressure']),p95ActualJoin=example,sourceExecutionSeconds=max((r.get('elapsedSeconds',0) for r in records),default=0),publisherRenewals=sum(line.startswith('PUBLISHER_AUTHORITY_RENEWED') for line in text.splitlines()),result=result,twccFeedbackReportsObserved=sum(feedback.values()),receiversEmittingTwccFeedback=sum(n>0 for n in feedback.values()),provenance=meta),sort_keys=True))
