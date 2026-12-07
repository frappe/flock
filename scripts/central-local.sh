#!/usr/bin/env bash
# Flock-owned Central only. Never operates the shared FC baseline.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
BENCH="$ROOT/.dev/control-bench"
SRC="$ROOT/.dev/central-src"
SITE=central.flock.localhost
CENTRAL_SHA=5b6565674df798e1f509d9a14c79ad30fc94f3fe
export FRAPPE_SITE="$SITE"
export LD_LIBRARY_PATH="$HOME/.local/opt/system/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
cli() { (cd "$BENCH/sites"; "$BENCH/env/bin/python" -m frappe.utils.bench_helper frappe "$@"); }
alive() {
  [[ -f "$BENCH/central-local.pid" ]] || return 1
  local pid; pid=$(cat "$BENCH/central-local.pid")
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null && [[ "$(readlink /proc/"$pid"/cwd)" == "$BENCH/sites" ]]
}
case "${1:-status}" in
init)
  umask 077
  ./scripts/control-bench.sh start
  if [[ ! -d "$SRC/.git" ]]; then
    git clone --branch develop --single-branch https://github.com/frappe/central.git "$SRC"
    git -C "$SRC" checkout --detach "$CENTRAL_SHA"
  fi
  [[ "$(git -C "$SRC" rev-parse HEAD)" == "$CENTRAL_SHA" ]] || { echo 'Central SHA mismatch; refusing installation'; exit 1; }
  [[ -z "$(git -C "$SRC" status --porcelain --untracked-files=no)" ]] || { echo 'Central source is modified'; exit 1; }
  uv pip install --python "$BENCH/env/bin/python" -e "$SRC"
  ln -sfn "$SRC" "$BENCH/apps/central"
  rg -qx central "$BENCH/sites/apps.txt" || echo central >> "$BENCH/sites/apps.txt"
  if [[ ! -f "$BENCH/sites/$SITE/site_config.json" ]]; then
    cli new-site "$SITE" --db-host 127.0.0.1 --db-port 3320 --db-root-username root --db-root-password "$(cat "$BENCH/root-password")" --admin-password "$(openssl rand -hex 32)"
  fi
  cli --site "$SITE" install-app central
  ;;
start)
  [[ -f "$BENCH/sites/$SITE/site_config.json" ]] || "$0" init
  ./scripts/control-bench.sh start
  if ! alive; then
    (cd "$BENCH/sites"; exec setsid nohup "$BENCH/env/bin/gunicorn" --workers 2 --bind 127.0.0.1:8021 --pid "$BENCH/central-local.pid" 'frappe.app:application') > "$BENCH/logs/central-local.log" 2>&1 < /dev/null &
  fi
  for _ in {1..50}; do alive && break; sleep .1; done
  alive
  ;;
stop) if alive; then kill "$(cat "$BENCH/central-local.pid")"; fi ;;
status) if alive; then echo 'Central running on 127.0.0.1:8021 (Host: central.flock.localhost)'; else echo 'Central stopped'; fi ;;
seed) "$BENCH/env/bin/python" "$ROOT/scripts/central-local-seed.py" ;;
reset)
  "$0" stop
  cli drop-site "$SITE" --force --no-backup --db-root-username root --db-root-password "$(cat "$BENCH/root-password")"
  rm -f "$ROOT/.dev/data/central-local.json"
  "$0" init
  "$0" seed
  "$0" start
  ;;
*) echo 'Usage: central-local.sh init|start|stop|status|seed|reset'; exit 2 ;;
esac
