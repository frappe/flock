#!/usr/bin/env python3
import json
import sys
from pathlib import Path
paths=[]
for line in Path(sys.argv[1]).read_text().splitlines():
 try:r=json.loads(line)
 except ValueError:continue
 if isinstance(r,dict) and 'producer' in r and r.get('packets',0)>1 and r.get('kind')=='video':paths.append(r)
assert paths,'No receiving media paths'
invalid=[(p['receiver'],p['kind']) for p in paths if not p.get('twccNegotiated',False) or not p.get('twccPackets',0) or not p.get('twccFeedbackEmitted',0)]
print('LIVE_PATHS',len(paths),'WITHOUT_VERIFIED_TWCC',len(invalid))
assert not invalid,'Receiver feedback negotiation/emission is not attested'
