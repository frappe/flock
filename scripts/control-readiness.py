#!/usr/bin/env python3
"""Conservative dev readiness: every control source change requires migration/reload."""
import hashlib
import json
import os
from pathlib import Path
import sys

root = Path(__file__).resolve().parent.parent
bench = root / '.dev/control-bench'
stamp = bench / 'ready-source.json'
files = sorted(p for p in (root / 'apps/flock_control').rglob('*')
               if p.is_file() and p.suffix in {'.py', '.json', '.txt'} and '__pycache__' not in p.parts)
digest = hashlib.sha256()
for path in files:
    digest.update(str(path.relative_to(root)).encode())
    digest.update(path.read_bytes())
source = digest.hexdigest()
if sys.argv[1] == 'record':
    stamp.write_text(json.dumps({'source': source, 'pid': int((bench / 'control.pid').read_text())}))
else:
    try:
        ready = json.loads(stamp.read_text())
        pid = int((bench / 'control.pid').read_text())
        os.kill(pid, 0)
        assert ready == {'source': source, 'pid': pid}
        assert Path(f'/proc/{pid}/cwd').resolve() == bench / 'sites'
        children = Path(f'/proc/{pid}/task/{pid}/children').read_text().split()
        assert len(children) >= 2
        boot = float(Path('/proc/stat').read_text().split('btime ')[1].splitlines()[0])
        newest = max(p.stat().st_mtime for p in files)
        for child in children:
            fields = Path(f'/proc/{child}/stat').read_text().rsplit(')', 1)[1].split()
            started = boot + int(fields[19]) / os.sysconf('SC_CLK_TCK')
            assert started >= newest

    except (OSError, ValueError, AssertionError):
        print('Control migrations pending or workers stale; run ./scripts/control-bench.sh start', file=sys.stderr)
        sys.exit(1)
