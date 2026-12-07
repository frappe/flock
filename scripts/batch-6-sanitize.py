import json
import subprocess
from pathlib import Path
repo=Path('/home/t3code/projects/flock')
sites=repo/'.dev/control-bench/sites'
(sites/'apps.txt').write_text('frappe\nflock_control\n')
p=sites/'control.localhost/site_config.json';c=json.loads(p.read_text());c['installed_apps']=['frappe','flock_control'];p.write_text(json.dumps(c))
sql="UPDATE `tabDefaultValue` SET defvalue='[\"frappe\",\"flock_control\"]' WHERE defkey='installed_apps';"
subprocess.run(['mariadb','--no-defaults','--socket=/work/run/db.sock','-u','root',c['db_name']],input=sql,text=True,check=True)
print('DISPOSABLE_APP_LIST=frappe,flock_control')
