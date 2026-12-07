#!/usr/bin/env bash
set -euo pipefail
repo=/home/t3code/projects/flock
cd "$repo"
export PATH=/work/bin:$PATH FLOCK_DATA_DIR="$repo/.dev/data"
export LD_LIBRARY_PATH="$repo/.dev/turn/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
# The disposable runtime carries only frappe and flock_control; the devbox
# bench may register additional local apps (e.g. central) that must not load
# here. Absolute paths are preserved by the repo bind mount.
printf 'frappe\nflock_control\n' > "$repo/.dev/control-bench/sites/apps.txt"
ln -sfn "$repo/apps/flock_control" "$repo/.dev/control-bench/apps/flock_control"
mkdir -p /work/db /work/logs /work/run
mariadb-install-db --no-defaults --datadir=/work/db --auth-root-authentication-method=normal > /work/logs/db-init.log 2>&1
mariadbd --no-defaults --user=root --datadir=/work/db --socket=/work/run/db.sock --pid-file=/work/run/db.pid --port=3320 --bind-address=127.0.0.1 --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci > /work/logs/db.log 2>&1 &
for _ in {1..100};do mariadb-admin --no-defaults --socket=/work/run/db.sock -u root ping >/dev/null 2>&1 && break;sleep .1;done
/work/python/bin/python3.14 - <<'PY'
import json,subprocess
from pathlib import Path
c=json.loads(Path('/work/database-user.json').read_text())
q=lambda s:"'"+s.replace("'","''")+"'"
name=c['db_name'];assert all(ch.isalnum() or ch=='_' for ch in name)
sql=f"CREATE DATABASE `{name}`; CREATE USER {q(c['db_user'])}@'127.0.0.1' IDENTIFIED BY {q(c['db_password'])}; GRANT ALL ON `{name}`.* TO {q(c['db_user'])}@'127.0.0.1';"
subprocess.run(['mariadb','--no-defaults','--socket=/work/run/db.sock','-u','root'],input=sql,text=True,check=True)
with open('/work/control.sql') as f:subprocess.run(['mariadb','--no-defaults','--socket=/work/run/db.sock','-u','root',name],stdin=f,check=True)
PY
redis-server --bind 127.0.0.1 --port 13320 --save '' --appendonly no > /work/logs/redis.log 2>&1 &
export VIRTUAL_ENV="$repo/.dev/control-bench/env"
"$VIRTUAL_ENV/bin/python" -m gunicorn --chdir "$repo/.dev/control-bench/sites" --workers 16 --bind 127.0.0.1:8020 --pid /work/run/control.pid flock_control.api:application > /work/logs/control.log 2>&1 &
# TURN stays private for this direct-UDP qualification; no TURN capacity inferred.
secret=$(cat "$FLOCK_DATA_DIR/turn-secret")
"$repo/.dev/turn/bin/turnserver" --no-tls --listening-ip=127.0.0.1 --relay-ip=127.0.0.1 --listening-port=3478 --min-port=52000 --max-port=52999 --realm=flock-scale --use-auth-secret --static-auth-secret="$secret" --log-file=stdout > /work/logs/turn.log 2>&1 &
wait
