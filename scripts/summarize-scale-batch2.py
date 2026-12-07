#!/usr/bin/env python3
"""Summarize only observed receiver output. Missing measurements remain absent."""
import json
import sys
import re
from pathlib import Path
from scale_records import read_records

def distribution(values):
 values=sorted(values)
 if not values:return None
 return dict(n=len(values),min=values[0],p50=values[len(values)//2],p95=values[min(len(values)-1,int(len(values)*.95))],max=values[-1])

for name in sys.argv[1:]:
 text=Path(name).read_text();records,recovery,_=read_records(text)
 joins=[r for r in records if 'timings' in r and 'receiver' in r]
 paths=[r for r in records if 'producer' in r and 'packets' in r]
 result=dict(artifact=name,host=re.search(r'^HOST=(.*)$',text,re.M)[1],sha=re.search(r'^SHA=(.*)$',text,re.M)[1],exit=re.findall(r'^EXIT=(.*)$',text,re.M),nonMeasurement='NON_MEASUREMENT_SMOKE' in text,joins=len(joins),paths=len(paths),errors=[r for r in records if 'error' in r])
 result['logRecovery']={k:v for k,v in recovery.items() if k!='goObjectSpans'}
 result['completed']=any('requested' in r and 'failures' in r for r in records)
 result['joinMs']={key:distribution([j['timings'][key] for j in joins if key in j['timings']]) for key in ('grantMs','joinReplyMs','readyMs')}
 result['firstRtpMs']={kind:distribution([p['firstMs'] for p in paths if p['kind']==kind and p['packets']]) for kind in ('audio','video')}
 result['queueMs']=distribution([j['serverTiming']['queueMs'] for j in joins if j.get('serverTiming')])
 for stage in ('consume','activate'):
  data=[j['serverTiming'][stage] for j in joins if j.get('serverTiming') and j['serverTiming'].get(stage)]
  result[stage+'Ms']=distribution([s['elapsedMs'] for s in data]);result[stage+'LockAcquisitionMs']=distribution([float(re.search(r'project_lock;dur=([\d.]+)',s['serverTiming'])[1]) for s in data if s.get('serverTiming')])
 result['media']=dict(noPackets=sum(p['packets']==0 for p in paths),noHoldProgress=sum(p.get('holdPackets',0)==0 for p in paths),sequenceDiscontinuities=sum(p['sequenceGaps'] for p in paths),videoHoldFps=distribution([p['holdFps'] for p in paths if p['kind']=='video']),videoDimensions=sorted(set(f"{p['width']}x{p['height']}" for p in paths if p['kind']=='video')),videoWithoutKeyframe=sum(p['kind']=='video' and not p['keyframes'] for p in paths))
 if paths:result['media']['connectionStates']={state:sum(p.get('connectionState')==state for p in paths) for state in sorted(set(p.get('connectionState','unobserved') for p in paths))}
 if paths:
  video=[p for p in paths if p['kind']=='video'];live=[p for p in video if p['packets']>1]
  result['twcc']=dict(negotiatedVideoPaths=sum(bool(p.get('twccNegotiated')) for p in video),liveVideoPaths=len(live),liveVideoWithSequenceHeaders=sum(p.get('twccPackets',0)>0 for p in live),receiversEmittingFeedback=len({p['receiver'] for p in paths if p.get('twccFeedbackEmitted',0)>0}))
 if not paths:result['media']=None
 print(json.dumps(result,sort_keys=True))
