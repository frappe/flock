#!/usr/bin/env python3
"""Avoid printing any candidate secret value while auditing retained logs."""
from pathlib import Path
import re
import sys
import gzip
import json
patterns=[r'"token"\s*:\s*"[A-Za-z0-9_-]{32,}"',r'Bearer\s+[A-Za-z0-9_-]{32,}',r'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',r'"credential"\s*:\s*"[^"\s]{12,}"']
found=[]
secrets=[]
for config in Path('.dev/data').glob('*secret'):
 value=config.read_text().strip()
 if len(value)>=12:secrets.append(value)
def collect(value):
 if isinstance(value,dict):
  for key,item in value.items():
   if key in ('secret','api_secret','password') and isinstance(item,str) and len(item)>=12:secrets.append(item)
   elif isinstance(item,(dict,list)):collect(item)
 elif isinstance(value,list):
  for item in value:collect(item)
for config in Path('.dev/data').glob('*.json'):
 try:collect(json.loads(config.read_text()))
 except ValueError:pass
root=Path(sys.argv[1]) if len(sys.argv)>1 else Path('.dev/evidence/scale-batch-2-artifacts')
for p in sorted([*root.rglob('*.log'),*root.rglob('*.log.gz')]):
 if p.name=='secret-pattern-check.log':continue
 text=gzip.open(p,'rt').read() if p.suffix=='.gz' else p.read_text()
 if any(re.search(pattern,text) for pattern in patterns) or any(value in text for value in secrets):found.append(str(p))
for p in found:print('CANDIDATE_REQUIRES_REVIEW',p,'<REDACTED>')
print('SECRET_PATTERN_CHECK', 'REVIEW_REQUIRED' if found else 'NO_MATCHES')
sys.exit(bool(found))
