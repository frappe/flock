#!/usr/bin/env python3
"""Explicit operator request. Never edits a spool or prints credentials."""
import argparse
import json
import urllib.request
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('--checkpoint',required=True,type=Path)
p.add_argument('--reason',required=True)
p.add_argument('--operator-credential-file',required=True,type=Path)
p.add_argument('--control',default='http://127.0.0.1:8020')
p.add_argument('--recovery-evidence',type=Path)
a=p.parse_args()
body=dict(checkpoint=a.checkpoint.read_bytes().decode("utf-8"),reason=a.reason)
if a.recovery_evidence: body['recovery']=json.loads(a.recovery_evidence.read_text())
payload=json.dumps(body).encode()
request=urllib.request.Request(a.control+'/operator/v1/usage-quarantine',data=payload,headers={'Authorization':'Bearer '+a.operator_credential_file.read_text().strip(),'X-Flock-Protocol':'1','Content-Type':'application/json'})
with urllib.request.urlopen(request,timeout=10) as response:print(response.read().decode())
