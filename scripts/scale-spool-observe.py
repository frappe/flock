#!/usr/bin/env python3
"""Read only the isolated probe's historic spool; never remove pending usage."""
import sqlite3
import json
from pathlib import Path
p=Path('.dev/data/metering-7899.sqlite').resolve()
c=sqlite3.connect(f'file:{p}?mode=ro',uri=True)
print('SPOOL',p)
print('CAPACITY',c.execute('select * from capacity').fetchall())
print('ACTIVE',c.execute('select count(*) from active').fetchone()[0])
row=c.execute('select body from records where ack=0 order by id limit 1').fetchone()
if row:
 b=json.loads(row[0]);print('FIRST_PENDING_WINDOW',json.dumps({k:b.get(k) for k in ('window_start','window_end','reason','waived','cumulative')}))
c.close()
