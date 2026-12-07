import time
import json
import os
from pathlib import Path
while not Path('/work/stop-sampling').exists():
 rows=[]
 for p in Path('/proc').iterdir():
  if not p.name.isdigit():continue
  try:
   st=(p/'stat').read_text().split(') ',1)[1].split();comm=(p/'comm').read_text().strip()
   if comm in ['node','mediasoup-worke','mediasoup-worker','mariadbd','redis-server','gunicorn','turnserver'] or comm.startswith('mediasoup'):
    rows.append(dict(pid=int(p.name),comm=comm,parent=int(st[1]),ticks=int(st[11])+int(st[12]),rssPages=int(st[21])))
  except (FileNotFoundError,ProcessLookupError,PermissionError):pass
 print(json.dumps(dict(remoteSample=True,host=os.uname().nodename,monotonic=time.monotonic(),clockTicks=os.sysconf('SC_CLK_TCK'),processes=rows,pressure={k:Path('/proc/pressure/'+k).read_text() for k in ['cpu','memory']},network={k:Path('/proc/net/'+k).read_text() for k in ['dev','snmp','udp']})),flush=True)
 time.sleep(1)
