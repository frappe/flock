#!/usr/bin/env python3
"""Summarize raw batch-9 records; preserve coverage and censored observations."""
import json
import math
import re
import sys
import collections
from itertools import pairwise
from pathlib import Path

def pct(xs):
 xs=sorted(v for v in xs if isinstance(v,(int,float)) and math.isfinite(v))
 return dict(n=len(xs),p50=xs[math.ceil(len(xs)*.5)-1],p95=xs[math.ceil(len(xs)*.95)-1],max=xs[-1]) if xs else dict(n=0)
def net(raw):
 row=next((line for line in raw.splitlines() if line.strip().startswith('eth0:')),None)
 if row:
  v=row.split(':')[1].split();return [int(v[0]),int(v[8])]
def summarize(path):
 objects=[];tagged=collections.defaultdict(list);header=[]
 for line in path.open():
  if line.startswith(('HOST=','SHA=','COMMAND=','EXIT=')):header.append(line.strip())
  try:
   if line.startswith('{'):objects.append(json.loads(line))
   elif ' {' in line or ' [' in line:
    k,_,v=line.partition(' ');tagged[k].append(json.loads(v))
  except (ValueError,TypeError):pass
 admitted={x['receiver']:x for x in objects if x.get('admitted')}; ready={x['receiver']:x for x in objects if 'timings'in x};paths=[x for x in objects if 'holdFps'in x]
 timings={k:pct([x['timings'].get(k) for x in ready.values()]) for k in ['admittedMs','grantMs','joinReplyMs','readyMs']}
 timings['admittedMs']=pct([x.get('admittedMs')for x in admitted.values()])
 first={kind:(pct([min(x['firstMs'] for x in paths if x['receiver']==i and x['kind']==kind and not x.get('dynamic') and x['firstMs']>0) for i in admitted if any(x['receiver']==i and x['kind']==kind and not x.get('dynamic') and x['firstMs']>0 for x in paths)]) if any(x.get('kind')==kind and not x.get('dynamic') and x.get('firstMs',0)>0 for x in paths) else dict(n=0)) for kind in ['audio','video']}
 switches=[r for x in tagged['SPEAKER_SWITCH'] for r in x['results']];successful=[x['ms'] for x in switches if x['ms']is not None];samples=tagged['SPOT_SAMPLE'];decode=[]
 if samples:
  for i in range(len(samples[0])):
   a,b=samples[0][i],samples[-1][i];aBy={(r.get('producerId'),r.get('statsId')):r for r in a['inbound']};pub={x['id']:x for x in b['publications']}
   for r in b['inbound']:
    old=aBy.get((r.get('producerId'),r.get('statsId')))
    if r.get('kind')=='video':
     element=next((x for x in b['videos'] if x['id']==r['producerId']),{})
     decode.append(dict(spot=i,producerId=r['producerId'],source=pub.get(r['producerId'],{}).get('source'),width=element.get('width'),height=element.get('height'),framesDecoded=r.get('framesDecoded'),intervalMs=b['at']-a['at'],fps=(r.get('framesDecoded',0)-old.get('framesDecoded',0))*1000/(b['at']-a['at']) if old and b['at']>a['at'] else None))
 hs=[x['workerHealth'] for x in objects if 'workerHealth'in x];workers=[]
 for i in range(12):
  ws=[w for h in hs for w in h.get('workers',[]) if w['index']==i]
  if not ws:continue
  workers.append(dict(index=i,cpu=pct([w.get('cpu',{}).get('percent') for w in ws]),participantsMax=max(w['participants'] for w in ws),rtcDropDelta=ws[-1]['udp']['drops']-ws[0]['udp']['drops'],pipeTransportsMax=max(w['pipes']['transports'] for w in ws),pipeReferencesMax=max(w['pipes']['references'] for w in ws),pipeSocketDropsMax=max([(s.get('drops') or 0) for w in ws for s in (w.get('pipes') or {}).get('sockets') or []]or[0])))
 sourceRows=[x for x in objects if 'nativePublisherStats'in x];emission=[]
 if len(sourceRows)>1:
  a,b=sourceRows[0],sourceRows[-1];dt=(b['at']-a['at'])/1000;old={r['id']:r for r in a['nativePublisherStats']}
  for r in b['nativePublisherStats']:
   if r['id']in old and dt>0:
    q=old[r['id']];emission.append(dict(publisher=r['publisher'],source=r['source'],producerId=r['id'],layerFps=[(v-q['layerFrames'][i])/dt for i,v in enumerate(r['layerFrames'])],layerMbit=[(v-q['layerBytes'][i])*8/dt/1e6 for i,v in enumerate(r['layerBytes'])]))
 rates=[]
 for a,b in pairwise(hs):
  a=a.get('hostMetrics',{});b=b.get('hostMetrics',{});an=net(a.get('network',{}).get('dev',''));bn=net(b.get('network',{}).get('dev',''));dt=(b.get('observedAt',0)-a.get('observedAt',0))/1000
  if an and bn and dt>0:rates.append([(bn[j]-an[j])*8/dt/1e6 for j in range(2)])
 control={stage:pct([x['serverTiming'].get(stage,{}).get('elapsedMs') for x in ready.values()]) for stage in ['admit']}
 controlHeaders={stage:{metric:pct([float(m.group(1)) for x in ready.values() if (m:=re.search(metric+r';dur=([0-9.]+)',x['serverTiming'].get(stage,{}).get('serverTiming','')))]) for metric in ['control','project_lock','room_lock']} for stage in ['admit']}
 probes=[x for x in objects if 'probeSupervisorPid'in x];guard=[x for x in objects if 'admissionProbeStop'in x]
 return dict(path=str(path),headers=header,row=tagged['NATIVE_ROW_RESULT'],ackGo=len(admitted),publisherAcks=len({x['publisherAdmitted']for x in objects if 'publisherAdmitted'in x}),spotAcks=len(tagged['SPOT_JOIN']),peakObservedParticipants=max([sum(w['participants']for w in h.get('workers',[]))for h in hs]or[0]),readyGo=len(ready),timingsMs=timings,firstRtpMs=first,speakerSwitch=dict(observed=len(switches),completedMs=(pct(successful) if successful else dict(n=0)),censored=[x for x in switches if x['ms']is None]),decode=decode,spotDemand=tagged['SPOT_JOIN'],publisherEmission=emission,workers=workers,pipeTotalsMax={k:max([sum(w['pipes'][k]for w in h.get('workers',[]))for h in hs]or[0])for k in ['transports','producers','consumers','references']},healthSamples=len(hs),healthUnavailable=sum('workerHealthUnavailable'in x for x in objects),hostMetricKeys=list(hs[0].get('hostMetrics',{}))if hs else [],nicMbit=dict(rx=pct([r[0] for r in rates]),tx=pct([r[1] for r in rates])),controlElapsedMs=control,controlHeaderMs=controlHeaders,encodedHoldFps={kind:(pct([x.get('holdFps')for x in paths if x.get('kind')==kind and x.get('expected') and not x.get('closed')]) if any(x.get('kind')==kind and x.get('expected') and not x.get('closed') for x in paths) else dict(n=0))for kind in ['audio','video']},pressureMax={k:max([x['pressure'].get(k,0) for x in probes]or[0]) for k in ['cpu','memory']},receiverRssMaxKiB=max([p.get('rssKiB',0) for x in probes for p in x['ownedProcesses'] if p.get('comm')=='receivers']or[0]),guard=guard,errors=dict(collections.Counter(str(x['error'])for x in objects if 'error'in x)),recordings=tagged['RECORDER_RESULT'],screenFrames=tagged['SCREEN_FRAME'],pathCount=len(paths),activeAudio=[x for x in objects if 'activeAudioPaths'in x])
paths=[Path(x) for x in sys.argv[1:]]
print(json.dumps([summarize(p) for p in paths],indent=2))
