#!/usr/bin/env python3
"""Regression replay of native queue observations under the actual public load."""
import re
import sys
from pathlib import Path
text=Path(sys.argv[1]).read_text()
observed=[(int(a),int(b)) for a,b in re.findall(r'\[DEBUG-scale-udp\] queued=(\d+) count=(\d+)',text)]
observed += [(int(a),int(b)) for a,b in re.findall(r'native_udp_send_queue_full \[bytes:(\d+), datagrams:(\d+)',text)]
assert observed,'No congestion observations; cannot pass this regression'
print(f'QUEUE_OBSERVATIONS={len(observed)} MAX_BYTES={max(x[0] for x in observed)} MAX_DATAGRAMS={max(x[1] for x in observed)}')
assert all(a<=1048576 and b<=1024 for a,b in observed),'Unbounded native UDP fallback queue observed'
