#!/usr/bin/env python3
"""Actual publisher encoder intervals, distinct from configured caps."""
import json
import sys
from pathlib import Path
from scale_records import publisher_snapshots
for name in sys.argv[1:]:
 snapshots=[];history={}
 for pubs in publisher_snapshots(Path(name).read_text()):
  snapshot={}
  for pi,items in enumerate(pubs):
   for source in items:
    for s in source['stats']:
     key=(source.get('publisher',pi),source['producer'],s['ssrc'])
     snapshot[key]=s;history.setdefault(key,[]).append(s)
  snapshots.append(snapshot)
 intervals=[]
 for key,rows in history.items():
   if len(rows)<2:continue
   before,s=rows[-2:]
   dt=(s['timestamp']-before['timestamp'])/1000
   if dt<=0:continue
   intervals.append(dict(publisher=key[0],producer=key[1],ssrc=key[2],kind=s['kind'],rid=s.get('rid'),seconds=dt,achievedBps=(s['bytesSent']-before['bytesSent'])*8/dt,packets=s['packetsSent']-before['packetsSent'],frames=s.get('framesEncoded',0)-before.get('framesEncoded',0),encodedFps=(s.get('framesEncoded',0)-before.get('framesEncoded',0))/dt if s['kind']=='video' else None,width=s.get('frameWidth'),height=s.get('frameHeight'),qualityLimitationReason=s.get('qualityLimitationReason'),keyframes=s.get('keyFramesEncoded',0)-before.get('keyFramesEncoded',0)))
 print(json.dumps(dict(artifact=name,snapshots=len(snapshots),lastIntervals=intervals),sort_keys=True))
