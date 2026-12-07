#!/usr/bin/env python3
"""Read-only timestamps for the live gateway spool; never acknowledge or edit it."""
import datetime
import json
import sqlite3
import sys
import time

connection = sqlite3.connect('file:.dev/data/metering-7880.sqlite?mode=ro', uri=True, isolation_level=None)
deadline = time.monotonic() + float(sys.argv[1] if len(sys.argv) > 1 else 180)
while time.monotonic() < deadline:
    connection.execute('BEGIN')
    pending, active = connection.execute('select pending,active from capacity where id=1').fetchone()
    head = connection.execute('select body from records where ack=0 order by id limit 1').fetchone()
    rows = [json.loads(row[0]) for row in connection.execute('select body from active')]
    connection.execute('COMMIT')
    floor = datetime.datetime.fromtimestamp(time.time()-15, datetime.UTC).replace(tzinfo=None)
    rows = [row for row in rows if row.get('leg_type') == 'direct' or datetime.datetime.fromisoformat(row['window_end']) >= floor]
    fields = ('connection', 'source_id', 'leg_type', 'sequence', 'window_end')
    def brief(row, fields=fields):
        return {key: row.get(key) for key in fields}
    print('SPOOL_DELIVERY_OBSERVATION', json.dumps(dict(at=int(time.time()*1000),pending=pending,active=active,
          head=brief(json.loads(head[0])) if head else None,sources=[brief(row) for row in rows])), flush=True)
    time.sleep(.5)
connection.close()
