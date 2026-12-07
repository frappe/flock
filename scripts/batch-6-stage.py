#!/usr/bin/env python3
"""Stage only this repo's disposable runtime; never print private config/dump."""
import os
import subprocess
import json
import tarfile
from pathlib import Path
root=Path.cwd();work=root/'.dev/scale-batch-6';stage=work/'stage';stage.mkdir(exist_ok=True)
b=root/'.dev/control-bench';conf=json.loads((b/'sites/control.localhost/site_config.json').read_text());pwd=(b/'root-password').read_text().strip()
env=dict(os.environ,MYSQL_PWD=pwd)
cmd=['/home/t3code/projects/exp/fc-bench/vendor/mariadb-11.8.6-linux-systemd-x86_64/bin/mariadb-dump','--no-defaults','--socket='+str(b/'mariadb.sock'),'-u','root','--single-transaction','--skip-lock-tables','--skip-comments',conf['db_name']]
for p in (root/'apps/flock_control').glob('**/doctype/*/*.json'):
 name=json.loads(p.read_text()).get('name')
 if name and name not in ['Project','Backend Credential']:cmd.insert(-1,'--ignore-table-data='+conf['db_name']+'.tab'+name)
with (stage/'control.sql').open('w') as out:subprocess.run(cmd,env=env,stdout=out,check=True)
print('PRIVATE_DB_DUMP_BYTES', (stage/'control.sql').stat().st_size)
python=Path(subprocess.check_output(['readlink','-f',str(b/'env/bin/python')],text=True).strip()).parent.parent
(stage/'python-path').write_text(str(python))
with tarfile.open(work/'runtime.tgz','w:gz',compresslevel=1) as out:
 for path in ['packages','apps/flock_control','tests/load','scripts','native','node_modules','package.json','yarn.lock','.dev/scale-batch-1/probe.js','.dev/native-worker.sha256','.dev/turnserver.conf','.dev/control-bench/env','.dev/control-bench/apps/frappe','.dev/control-bench/sites','.dev/turn']:
  out.add(root/path,arcname='repo/'+path,filter=lambda t:None if '/.git/' in t.name or '/__pycache__/' in t.name else t)
 out.add(python,arcname='python')
 out.add(Path(subprocess.check_output(['which','node'],text=True).strip()).resolve(),arcname='node')
 for name in ['fleet-secret','turn-secret','backend-alpha.json','backend-beta.json','credentials.json']:
  out.add(root/'.dev/data'/name,arcname='repo/.dev/data/'+name)
 out.add(stage/'control.sql',arcname='control.sql')
 out.add(stage/'python-path',arcname='python-path')
print('RUNTIME_ARCHIVE_BYTES',(work/'runtime.tgz').stat().st_size)
(stage/'database-user.json').write_text(json.dumps({k:conf[k] for k in ['db_name','db_password','db_user']}));os.chmod(stage/'database-user.json',0o600)
