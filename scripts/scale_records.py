"""Demultiplex complete JSON objects from the retained concurrent stdout stream.

No field is synthesized. JSON producers emit no literal CR/LF inside JSON strings,
so record separators can be removed. Local supervisor writes are complete regular
file writes; remote receiver objects are small pipe writes. Remove those verified
objects before decoding the large remote monitor records they interrupted.
"""
import json
import re
import hashlib
DECODER=json.JSONDecoder()
GO_START=re.compile(r'\{"(?:twccNegotiated|connectionState|temporalLayers|kind|receiver|error|failures)"\s*:')
def is_go(r):
 return isinstance(r,dict) and (('producer'in r and 'packets'in r) or ('receiver'in r and ('timings'in r or 'error'in r)) or all(k in r for k in ('requested','paths','failures')))
def extract(text,pattern,predicate):
 found=[]
 for m in pattern.finditer(text):
  try:r,end=DECODER.raw_decode(text,m.start())
  except ValueError:continue
  if predicate(r):found.append((m.start(),end,r,text[m.start():end]))
 return found
def remove(text,items):
 parts=[];at=0
 for begin,end,_,_ in items:
  if begin<at:continue
  parts.append(text[at:begin]);at=end
 parts.append(text[at:]);return ''.join(parts)
def read_records(text):
 standalone=[]
 for line in text.splitlines():
  try:r=json.loads(line)
  except ValueError:continue
  if is_go(r):standalone.append(r)
 normalized=text.replace('\n','').replace('\r','')
 local=extract(normalized,re.compile(r'\{"probeSupervisorPid"\s*:'),lambda r:isinstance(r,dict) and 'ownedProcesses'in r)
 remote_stream=remove(normalized,local)
 pion=re.compile(r'pc ERROR: \d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2} Incoming unhandled RTP ssrc\(1234\), OnTrack will not be fired\. (?:EOF|codec not found)')
 diagnostics=pion.findall(remote_stream)
 remote_stream=pion.sub('',remote_stream)
 go=extract(remote_stream,GO_START,is_go)
 cleaned=remove(remote_stream,go)
 other=extract(cleaned,re.compile(r'\{"(?:remoteSample|competing)"\s*:'),lambda r:isinstance(r,dict) and ('remoteSample'in r or 'competing'in r))
 records=[r for _,_,r,_ in local]+[r for _,_,r,_ in go]+[r for _,_,r,_ in other]
 ids=[(r.get('receiver'),r.get('producer'),'path' if 'packets'in r else 'join' if 'timings'in r else 'error' if 'error'in r else 'summary') for _,_,r,_ in go]
 if len(ids)!=len(set(ids)):raise ValueError('Duplicate receiver record in recovered stream')
 diagnostic=dict(pionDiagnosticCount=len(diagnostics),pionDiagnosticsSha256=hashlib.sha256(''.join(diagnostics).encode()).hexdigest(),rawUtf8Sha256=hashlib.sha256(text.encode()).hexdigest(),localSamples=len(local),remoteSamples=sum(bool(r.get('remoteSample')) for _,_,r,_ in other),goRecords=len(go),standaloneGoRecords=len(standalone),recoveredGoRecords=len(go)-len(standalone),normalizedStreamSha256=hashlib.sha256(remote_stream.encode()).hexdigest(),method='remove CR/LF framing, extract verified local JSON objects, then exact complete Go objects; no numeric reconstruction')
 required={'twccNegotiated','twccPackets','twccFeedbackEmitted','connectionState','iceState','temporalLayers','resolutions','receiver','holdPackets','holdFrames','holdFps','kind','producer','packets','bytes','payloadChanges','timestampChanges','sequenceGaps','completeFrames','keyframes','width','height','firstMs','ssrc'}
 for r in records:
  if 'producer'in r and 'packets'in r:
   assert required<=r.keys(), 'Incomplete or contaminated native health schema'
   assert r['kind'] in ('audio','video')
   assert re.fullmatch(r'[0-9a-f-]{36}',r['producer'])
 if diagnostic['recoveredGoRecords']:
  diagnostic['goObjectSpans']=[dict(start=a,end=b,sha256=hashlib.sha256(raw.encode()).hexdigest(),receiver=r.get('receiver'),producer=r.get('producer')) for a,b,r,raw in go]
 return records,diagnostic,cleaned

def publisher_snapshots(text):
 _,_,cleaned=read_records(text)
 for m in re.finditer(r'PUBLISHER_STATS\s*\[',cleaned):
  start=cleaned.index('[',m.start())
  try:r,_=DECODER.raw_decode(cleaned,start)
  except ValueError:continue
  if isinstance(r,list):yield r
