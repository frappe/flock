#!/usr/bin/env python3
"""Exercise the collector with child records larger than PIPE_BUF."""
import json
import subprocess
import sys
child='import json,time\nfor i in range(40):\n print(json.dumps(dict(fixtureRecord=i,payload="x"*100000)),flush=True)\n time.sleep(.04)'
p=subprocess.run([sys.executable,'scripts/scale-admission.py',sys.executable,'-c',child],capture_output=True,text=True)
assert p.returncode==0,(p.returncode,p.stderr)
records=[json.loads(line) for line in p.stdout.splitlines()]
fixtures=[r for r in records if 'fixtureRecord'in r]
samples=[r for r in records if 'probeSupervisorPid'in r]
assert [r['fixtureRecord'] for r in fixtures]==list(range(40))
assert all(r['payload']=='x'*100000 for r in fixtures)
assert samples
print('COLLECTOR_SERIALIZATION_OK records=40 payloadBytesPerRecord=100000 supervisorSamples='+str(len(samples)))
