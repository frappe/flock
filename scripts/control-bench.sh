#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
BENCH="$ROOT/.dev/control-bench"
export FLOCK_DATA_DIR="${FLOCK_DATA_DIR:-$ROOT/.dev/data}"
export CONTROL_DB_PORT="${CONTROL_DB_PORT:-3320}" CONTROL_REDIS_PORT="${CONTROL_REDIS_PORT:-13320}" CONTROL_PORT="${CONTROL_PORT:-8020}"
MDB=""
MARIADBD_BIN=""
MARIADB_INSTALL_DB_BIN=""
MARIADB_ADMIN_BIN=""
MARIADB_CLIENT_BIN=""
resolve_mariadb() {
  if [[ -n "${CONTROL_MARIADB_HOME:-}" ]]; then
    MDB="$CONTROL_MARIADB_HOME"
  elif command -v mariadbd >/dev/null 2>&1; then
    local found
    found=$(readlink -f "$(command -v mariadbd)")
    MDB=$(dirname "$(dirname "$found")")
  elif [[ -x /usr/sbin/mariadbd ]]; then
    MDB=/usr
  elif [[ -x /opt/flock/vendor/mariadb/bin/mariadbd ]]; then
    MDB=/opt/flock/vendor/mariadb
  fi
  if [[ -n "$MDB" ]]; then
    if [[ -x "$MDB/bin/mariadbd" ]]; then MARIADBD_BIN="$MDB/bin/mariadbd"
    elif [[ -x "$MDB/sbin/mariadbd" ]]; then MARIADBD_BIN="$MDB/sbin/mariadbd"; fi
    if [[ -x "$MDB/scripts/mariadb-install-db" ]]; then MARIADB_INSTALL_DB_BIN="$MDB/scripts/mariadb-install-db"
    elif [[ -x "$MDB/bin/mariadb-install-db" ]]; then MARIADB_INSTALL_DB_BIN="$MDB/bin/mariadb-install-db"; fi
    if [[ -x "$MDB/bin/mariadb-admin" ]]; then MARIADB_ADMIN_BIN="$MDB/bin/mariadb-admin"; fi
    if [[ -x "$MDB/bin/mariadb" ]]; then MARIADB_CLIENT_BIN="$MDB/bin/mariadb"; fi
  fi
}
require_mariadb() {
  if [[ -z "$MARIADBD_BIN" || -z "$MARIADB_INSTALL_DB_BIN" || -z "$MARIADB_ADMIN_BIN" || -z "$MARIADB_CLIENT_BIN" ]]; then
    echo 'MariaDB not found; install mariadb-server or set CONTROL_MARIADB_HOME' >&2
    exit 1
  fi
}
resolve_mariadb
export PATH="${MDB:+$MDB/bin:}$BENCH/env/bin:$PATH"
if [[ -n "${CONTROL_REDIS_LIBS:-}" ]]; then
  export LD_LIBRARY_PATH="$CONTROL_REDIS_LIBS${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
elif command -v redis-server >/dev/null 2>&1; then
  redis_prefix=$(dirname "$(dirname "$(readlink -f "$(command -v redis-server)")")")
  if [[ "$redis_prefix" != /usr && "$redis_prefix" != / && -d "$redis_prefix/lib/x86_64-linux-gnu" ]]; then
    export LD_LIBRARY_PATH="$redis_prefix/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
fi
export FRAPPE_SITE=control.localhost
cli() { (cd "$BENCH/sites"; "$BENCH/env/bin/python" -m frappe.utils.bench_helper frappe "$@"); }
env_python() { "$BENCH/env/bin/python" -c 'import frappe, flock_control.api' >/dev/null 2>&1; }
ensure_env() {
  [[ -x "$BENCH/env/bin/python" ]] || { rm -rf -- "$BENCH/env"; uv venv --python 3.14 "$BENCH/env"; }
  uv pip install --python "$BENCH/env/bin/python" -e "$BENCH/apps/frappe" -e "$ROOT/apps/flock_control" -r "$ROOT/scripts/control-requirements.lock"
  ln -sfn "$ROOT/apps/flock_control" "$BENCH/apps/flock_control"
}
alive() {
  local pid cwd
  [[ -f "$BENCH/$1.pid" ]] || return 1
  pid=$(cat "$BENCH/$1.pid" 2>/dev/null) || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null || return 1
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null) || return 1
  [[ "$cwd" == "$BENCH" || "$cwd" == "$BENCH/"* ]]
}
control_children() {
  local pid
  pid=$(cat "$BENCH/control.pid" 2>/dev/null) || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  cat "/proc/$pid/task/$pid/children" 2>/dev/null
}
control_worker_count() {
  local pids
  pids=$(control_children 2>/dev/null) || { echo 0; return 0; }
  set -- $pids
  echo "$#"
}
control_accepting() {
  (exec 3<>"/dev/tcp/127.0.0.1/$CONTROL_PORT") 2>/dev/null
}
wait_control_accepting() {
  local tries="$1" try
  for ((try = 0; try < tries; try++)); do
    if control_accepting && (( $(control_worker_count) >= 2 )); then return 0; fi
    sleep .1
  done
  return 1
}
wait_control_reloaded() {
  local old="$1" tries="$2" try child remaining children
  for ((try = 0; try < tries; try++)); do
    if alive control; then
      remaining=0
      for child in $old; do
        kill -0 "$child" 2>/dev/null && remaining=1
      done
      if (( remaining == 0 )) && control_accepting; then
        children=$(control_children 2>/dev/null) || children=""
        set -- $children
        (( $# >= 2 )) && return 0
      fi
    fi
    sleep .1
  done
  return 1
}
# Central shares this DB/Redis. Keep control outside the media stack's cgroup.
control_unit="flock-control-$(printf '%s' "$ROOT" | sha256sum | cut -c1-12)"
if [[ "${1:-status}" == start && "${FLOCK_CONTROL_SERVICE:-0}" != 1 ]]; then
  owned=1
  for name in mariadb redis control; do
    if ! alive "$name" || ! grep -Fq "$control_unit" "/proc/$(cat "$BENCH/$name.pid" 2>/dev/null)/cgroup" 2>/dev/null; then owned=0; fi
  done
  if systemctl --user is-active --quiet "$control_unit" && [[ "$owned" == 1 ]]; then
    env FLOCK_CONTROL_SERVICE=1 "$ROOT/scripts/control-bench.sh" refresh
    exit 0
  fi
  if alive mariadb || alive redis || alive control || systemctl --user is-active --quiet "$control_unit"; then
    echo 'Recovering owned control daemons in their independent service'
    env FLOCK_CONTROL_SERVICE=1 "$ROOT/scripts/control-bench.sh" stop
  fi
  control_env=(FLOCK_CONTROL_SERVICE=1)
  for name in PATH LD_LIBRARY_PATH FLOCK_DATA_DIR FLOCK_RECORDING_REALM CONTROL_PORT CONTROL_DB_PORT CONTROL_REDIS_PORT CONTROL_MARIADB_HOME CONTROL_REDIS_LIBS CONTROL_DB_BUFFER_POOL_SIZE CONTROL_DB_BUFFER_POOL_MAX CONTROL_WORKERS CONTROL_GUNICORN_TIMEOUT FLOCK_PROJECT_SPEECH_MINUTES; do
    [[ ! -v "$name" ]] || control_env+=("$name=${!name}")
  done
  exec systemd-run --user --quiet --collect --unit="$control_unit" --property=Type=oneshot --property=RemainAfterExit=yes --property=KillMode=control-group --property=TimeoutStopSec=15s env "${control_env[@]}" "$ROOT/scripts/control-bench.sh" start
fi
write_common_config() {
  local with_creds=${1:-0}
  "$BENCH/env/bin/python" - "$BENCH" "$with_creds" <<'PY'
import json, secrets, sys
from pathlib import Path
bench = Path(sys.argv[1]).resolve()
sock = f'unix://{bench}/redis.sock'
path = bench / 'sites' / 'common_site_config.json'
cfg = {}
if path.exists():
    try:
        loaded = json.loads(path.read_text(encoding='utf8'))
        if isinstance(loaded, dict):
            cfg = loaded
    except Exception:
        pass
cfg.update(redis_cache=sock, redis_queue=sock, developer_mode=1)
if sys.argv[2] == '1':
    cfg['root_password'] = (bench / 'root-password').read_text(encoding='utf8').strip()
    cfg['admin_password'] = secrets.token_hex(32)
else:
    cfg.pop('root_password', None)
    cfg.pop('admin_password', None)
path.write_text(json.dumps(cfg))
PY
}
services() {
  require_mariadb
  mkdir -p "$BENCH/mariadb" "$BENCH/logs" "$BENCH/config"
  # Keep the local qualification cache budget explicit and persistent. The
  # default fits small development hosts; larger retained ledgers need a sized
  # profile. Preserve FULL commit durability and the fixed owned data directory.
  if [[ ! -f "$BENCH/config/mariadb-memory.cnf" ]]; then
    pool="${CONTROL_DB_BUFFER_POOL_SIZE:-1G}" maximum="${CONTROL_DB_BUFFER_POOL_MAX:-4G}"
    [[ "$pool" =~ ^[0-9]+[MG]$ && "$maximum" =~ ^[0-9]+[MG]$ ]] || { echo 'Invalid control DB cache size'; return 1; }
    printf '[mysqld]\ninnodb-buffer-pool-size=%s\ninnodb-buffer-pool-size-max=%s\n' "$pool" "$maximum" > "$BENCH/config/mariadb-memory.cnf"
    chmod 600 "$BENCH/config/mariadb-memory.cnf"
  fi
  if [[ ! -d "$BENCH/mariadb/mysql" ]]; then
    "$MARIADB_INSTALL_DB_BIN" --no-defaults --basedir="$MDB" --datadir="$BENCH/mariadb" --auth-root-authentication-method=normal >"$BENCH/logs/db-init.log" 2>&1
  fi
  if ! alive mariadb; then
    (cd "$BENCH"; exec setsid nohup "$MARIADBD_BIN" --defaults-file="$BENCH/config/mariadb-memory.cnf" --basedir="$MDB" --datadir="$BENCH/mariadb" --socket="$BENCH/mariadb.sock" --port="$CONTROL_DB_PORT" --bind-address=127.0.0.1 --pid-file="$BENCH/mariadb.pid" --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci --innodb-flush-log-at-trx-commit=1) >"$BENCH/logs/mariadb.log" 2>&1 < /dev/null &
  fi
  local db_pwd=""
  [[ ! -f "$BENCH/root-password" ]] || db_pwd=$(cat "$BENCH/root-password")
  for _ in {1..100}; do MYSQL_PWD="$db_pwd" "$MARIADB_ADMIN_BIN" --no-defaults --socket="$BENCH/mariadb.sock" -u root ping >/dev/null 2>&1 && break; sleep .1; done
  MYSQL_PWD="$db_pwd" "$MARIADB_ADMIN_BIN" --no-defaults --socket="$BENCH/mariadb.sock" -u root ping >/dev/null
  if [[ -f "$BENCH/sites/common_site_config.json" ]] && grep -q '"redis://' "$BENCH/sites/common_site_config.json"; then
    write_common_config 0
  fi
  if alive redis && [[ ! -S "$BENCH/redis.sock" ]]; then
    kill "$(cat "$BENCH/redis.pid")" 2>/dev/null || true
    for _ in {1..30}; do alive redis || break; sleep .1; done
  fi
  if ! alive redis; then
    rm -f "$BENCH/redis.pid" "$BENCH/redis.sock"
    (cd "$BENCH"; exec setsid nohup redis-server --port 0 --unixsocket "$BENCH/redis.sock" --unixsocketperm 600 --save '' --appendonly no --pidfile "$BENCH/redis.pid") >"$BENCH/logs/redis.log" 2>&1 < /dev/null &
  fi
  for _ in {1..50}; do
    if alive redis && redis-cli -s "$BENCH/redis.sock" ping >/dev/null 2>&1; then break; fi
    sleep .1
  done
  if ! alive redis || ! redis-cli -s "$BENCH/redis.sock" ping >/dev/null 2>&1; then
    echo 'Own Redis failed; see control-bench/logs/redis.log' >&2
    tail -n 20 "$BENCH/logs/redis.log" >&2 || true
    return 1
  fi
}
reload_control() {
  pid=$(cat "$BENCH/control.pid")
  old_workers=$(control_children || true)
  kill -HUP "$pid"
  wait_control_reloaded "$old_workers" 50 || echo 'Control reload still settling; continuing' >&2
}
refresh() {
  # Migrate before reloading: old workers keep serving until the schema is ready.
  cli --site control.localhost migrate
  if alive control; then reload_control; fi
  python3 "$ROOT/scripts/control-readiness.py" record
}
case "${1:-status}" in
init)
  umask 077
  mkdir -p "$BENCH/apps" "$BENCH/sites" "$BENCH/logs" "$BENCH/config"
  frappe_revision=1bb71e74436a8837b861082cd1b0a6e2901b496d
  if [[ ! -d "$BENCH/apps/frappe" ]]; then
    (
      frappe_stage=$(mktemp -d "$BENCH/apps/frappe.XXXXXXXX")
      trap 'rm -rf -- "$frappe_stage"' EXIT
      git -C "$frappe_stage" init --quiet
      git -C "$frappe_stage" remote add origin https://github.com/frappe/frappe.git
      git -C "$frappe_stage" fetch --depth 1 origin "$frappe_revision"
      git -C "$frappe_stage" checkout --detach FETCH_HEAD
      mv -T "$frappe_stage" "$BENCH/apps/frappe"
    )
  fi
  [[ "$(git -C "$BENCH/apps/frappe" rev-parse HEAD)" == "$frappe_revision" ]]
  ensure_env
  printf 'frappe\nflock_control\n' > "$BENCH/sites/apps.txt"
  write_common_config 0
  services
  if [[ ! -f "$BENCH/root-password" ]]; then
    openssl rand -hex 32 > "$BENCH/root-password"
    chmod 600 "$BENCH/root-password"
    "$MARIADB_CLIENT_BIN" --no-defaults --socket="$BENCH/mariadb.sock" -u root <<SQL
ALTER USER 'root'@'localhost' IDENTIFIED BY '$(cat "$BENCH/root-password")';
SQL
  fi
  if [[ ! -f "$BENCH/sites/control.localhost/.installed" ]]; then
    trap 'write_common_config 0' EXIT
    write_common_config 1
    cli new-site control.localhost --db-host 127.0.0.1 --db-port "$CONTROL_DB_PORT" --db-root-username root --install-app flock_control
    write_common_config 0
    trap - EXIT
  fi
  touch "$BENCH/sites/control.localhost/.installed"
  cli --site control.localhost execute flock_control.bootstrap.run
  ;;
start)
  ran_init=0
  if [[ ! -f "$BENCH/sites/control.localhost/.installed" ]]; then
    "$0" init
    ran_init=1
  fi
  if [[ -L "$BENCH/apps/flock_control" || ! -e "$BENCH/apps/flock_control" ]]; then
    ln -sfn "$ROOT/apps/flock_control" "$BENCH/apps/flock_control"
  fi
  for secret in "$BENCH/root-password" "$BENCH/config/mariadb-memory.cnf" \
    "$BENCH/sites/common_site_config.json" "$BENCH/sites/control.localhost/site_config.json"; do
    [[ ! -f "$secret" ]] || chmod 600 "$secret"
  done
  services
  if (( ran_init == 0 )) && ! env_python; then
    echo 'Control environment is stale; rebuilding it' >&2
    ensure_env
  fi
  if (( ran_init == 0 )) && [[ "${CONTROL_SKIP_MIGRATE:-0}" != 1 ]]; then
    cli --site control.localhost migrate
  fi
  was_alive=0
  if alive control; then was_alive=1; fi
  if (( was_alive == 0 )); then
    (cd "$BENCH"; exec setsid nohup env FLOCK_DATA_DIR="$FLOCK_DATA_DIR" FLOCK_RECORDING_REALM="${FLOCK_RECORDING_REALM:-default}" FLOCK_CONTROL_REUSE_SESSION=1 "$BENCH/env/bin/gunicorn" --chdir "$BENCH/sites" --config "$ROOT/apps/flock_control/flock_control/gunicorn_conf.py" --workers "${CONTROL_WORKERS:-6}" --max-requests 10000 --max-requests-jitter 1000 --timeout "${CONTROL_GUNICORN_TIMEOUT:-30}" --graceful-timeout 15 --keep-alive 5 --bind "127.0.0.1:$CONTROL_PORT" --pid "$BENCH/control.pid" flock_control.api:application) >"$BENCH/logs/control.log" 2>&1 < /dev/null &
  fi
  for _ in {1..50}; do alive control && break; sleep .1; done
  alive control || { echo 'Control failed; see control-bench/logs/control.log'; exit 1; }
  if (( was_alive == 1 )); then
    reload_control
  else
    wait_control_accepting 100 || { echo 'Control did not accept connections; see control-bench/logs/control.log'; exit 1; }
  fi
  python3 "$ROOT/scripts/control-readiness.py" record
  ;;
stop)
  for name in control redis mariadb; do
    if alive "$name"; then
      kill "$(cat "$BENCH/$name.pid")"
      for _ in {1..100}; do alive "$name" || break; sleep .1; done
    fi
  done
  if [[ "$(systemctl --user show "$control_unit" --property=LoadState --value 2>/dev/null)" == loaded ]]; then
    systemctl --user stop "$control_unit"
  fi
  ;;
refresh) refresh ;;
check) python3 "$ROOT/scripts/control-readiness.py" check ;;
status) for name in mariadb redis control; do if alive "$name"; then echo "$name running"; else echo "$name stopped"; fi; done ;;
migrate) services; cli --site control.localhost migrate; if alive control; then kill -HUP "$(cat "$BENCH/control.pid")"; fi ;;
provision) shift; (cd "$BENCH/sites"; "$BENCH/env/bin/python" -m flock_control.provisioning "$@") ;;
cleanup-node) shift; "$BENCH/env/bin/python" -m flock_control.node_fixture_cleanup "$@" ;;
cleanup-bench) shift; mkdir -p "$ROOT/.dev"; flock "$ROOT/.dev/throughput-bench.lock" "$BENCH/env/bin/python" -m flock_control.benchmark_cleanup "$@" ;;
test) services; (cd "$BENCH/sites"; env FLOCK_DATA_DIR="$FLOCK_DATA_DIR" "$BENCH/env/bin/python" -m pytest "$ROOT/apps/flock_control/flock_control/tests" -v) ;;
*) echo 'Usage: control-bench.sh init|start|stop|status|migrate|test|provision|cleanup-bench|cleanup-node'; exit 2 ;;
esac
