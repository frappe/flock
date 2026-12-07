#!/usr/bin/env python3
"""Validate native replay fixture pixels independently with an installed decoder."""
import json
import struct
import sys
import hashlib
from pathlib import Path
import cv2
import numpy as np
root=Path(sys.argv[1]);out=Path(sys.argv[2]);out.mkdir(parents=True,exist_ok=True);inputs={};report=[]
def read(path):
 data=path.read_bytes();offset=0;frames=[]
 while offset<len(data):
  n=int.from_bytes(data[offset:offset+4],'big');offset+=4
  if not n or offset+n>len(data):raise ValueError('Incomplete frame '+str(path))
  frames.append(data[offset:offset+n]);offset+=n
 return frames
def size(b):
 if len(b)>=10 and b[0]&1==0 and b[3:6]==b'\x9d\x01\x2a':return int.from_bytes(b[6:8],'little')&16383,int.from_bytes(b[8:10],'little')&16383
for layer in range(3):
 for p in (root/f'layer{layer}').glob('*.frames'):
  frames=read(p);dims={size(b) for b in frames};camera=(320<<layer,180<<layer)
  if camera in dims:inputs[['q','h','f'][layer]]=str(p)
  if (1920,1080) in dims:inputs['screen']=str(p)
  if p.name.startswith('audio-'):inputs['audio']=str(p)
assert len(inputs)==5,inputs
failed=False
for key in ['q','h','f','screen']:
 p=Path(inputs[key]);width,height,fps={'q':(320,180,30),'h':(640,360,30),'f':(1280,720,30),'screen':(1920,1080,15)}[key];all_frames=read(p);start=next(i for i,b in enumerate(all_frames) if size(b)==(width,height));frames=[]
 for b in all_frames[start:]:
  if size(b) and size(b)!=(width,height):break
  frames.append(b)
 ivf=out/(key+'.ivf')
 with ivf.open('wb') as f:
  f.write(struct.pack('<4sHH4sHHIIII',b'DKIF',0,32,b'VP80',width,height,fps,1,len(frames),0))
  for i,b in enumerate(frames):f.write(struct.pack('<IQ',len(b),i));f.write(b)
 c=cv2.VideoCapture(str(ivf));count=0;chromatic=[]
 while True:
  ok,frame=c.read()
  if not ok:break
  if count%30==0:
   if key=='screen':chromatic.append(dict(frame=count,fraction=float(np.mean((np.max(frame,axis=2)-np.min(frame,axis=2))>12))))
   if count in [0,30,120]:cv2.imwrite(str(out/(key+f'-{count}.png')),frame)
  count+=1
 c.release();bad=count!=len(frames) or any(x['fraction']>.005 for x in chromatic);failed|=bad
 row=dict(key=key,path=str(p),sha256=hashlib.sha256(p.read_bytes()).hexdigest(),frames=len(frames),decoded=count,width=width,height=height,fps=fps,meanPayloadMbps=sum(map(len,frames))/len(frames)*fps*8/1e6,chromaticSamples=chromatic,failed=bad)
 report.append(row);print('REPLAY_INPUT',json.dumps(row),flush=True)
(out/'validation.json').write_text(json.dumps(dict(decoder='OpenCV '+cv2.__version__,inputs=inputs,results=report,failed=failed),indent=2));(out/'inputs.json').write_text(json.dumps(inputs));raise SystemExit(2 if failed else 0)
