#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
unit=flock-suite-local-pilot
case "${1:-status}" in
  start)
    [[ -f .dev/suite-pilot/state.json ]] || { echo 'Run .dev/control-bench/env/bin/python scripts/setup-suite-pilot.py first'; exit 1; }
    if systemctl --user is-active --quiet "$unit"; then echo 'Local pilot already running'; exit 0; fi
    python3 scripts/check-suite-pilot-assets.py --sdk-only
    # Bind probes fail before starting any new process if a port is in use.
    python3 - <<'PY'
import os
import socket
listen_ip=os.environ.get('TURN_LISTEN_IP') or os.environ.get('RTC_LISTEN_IP') or '127.0.0.1'
held=[]
for ip,port,kind in [('127.0.0.1',18082,socket.SOCK_STREAM),('127.0.0.1',18083,socket.SOCK_STREAM),('127.0.0.1',18084,socket.SOCK_STREAM),('127.0.0.1',15766,socket.SOCK_STREAM),(listen_ip,50576,socket.SOCK_DGRAM),(listen_ip,13479,socket.SOCK_STREAM),(listen_ip,13479,socket.SOCK_DGRAM)]:
    s=socket.socket(socket.AF_INET,kind);s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind((ip,port));held.append(s)
PY
    systemd-run --user --quiet --collect --unit="$unit" --working-directory="$PWD" \
      --property=KillMode=mixed --property=TimeoutStopSec=20s \
      env "PATH=$PATH" "FLOCK_PROCESSING_POOL=pilot" "FLOCK_RECORDING_REALM=pilot" "$PWD/node_modules/.bin/tsx" "$PWD/scripts/suite-pilot-runtime.ts"
    ;;
  share|unshare|share-status)
    action=$1; shift
    mkdir -p .dev/suite-pilot/private
    exec 9>.dev/suite-pilot/private/share.lock
    flock -x 9
    share_unit=flock-suite-pilot-share
    if [[ "$action" == unshare ]]; then
      systemctl --user stop "$share_unit" 2>/dev/null || true
      rm -f .dev/suite-pilot/share-state.json
      echo 'Pilot not shared'; exit 0
    fi
    if [[ "$action" == share-status ]]; then
      if systemctl --user is-active --quiet "$share_unit" && [[ -f .dev/suite-pilot/share-state.json ]]; then
        cat .dev/suite-pilot/share-state.json
      else echo 'Pilot not shared (no active share service)'; fi
      exit 0
    fi
    if systemctl --user is-active --quiet "$share_unit"; then echo 'Share service already active; use share-status or unshare'; exit 1; fi
    python3 scripts/check-suite-pilot-assets.py --sdk-only
    systemctl --user is-active --quiet "$unit" || { echo 'Start pilot first'; exit 1; }
    rm -f .dev/suite-pilot/share-state.json
    systemctl --user reset-failed "$share_unit" 2>/dev/null || true
    systemd-run --user --quiet --collect --unit="$share_unit" --working-directory="$PWD" \
      --property=KillMode=control-group --property=TimeoutStopSec=10s \
      env "PATH=$PATH" "$PWD/node_modules/.bin/tsx" "$PWD/scripts/suite-pilot-share.ts" "$@" 9>&-
    for ((i=0;i<120;i++)); do
      if [[ -f .dev/suite-pilot/share-state.json ]] && python3 -c 'import json; assert json.load(open(".dev/suite-pilot/share-state.json"))["phase"]=="ready"' 2>/dev/null; then
        python3 -c 'import json; s=json.load(open(".dev/suite-pilot/share-state.json")); room=json.load(open(".dev/suite-pilot/state.json"))["room"]; print(s["origin"]+"/meet/internal-sdk/"+room)'; exit 0
      fi
      if ! systemctl --user is-active --quiet "$share_unit"; then break; fi
      sleep 1
    done
    systemctl --user stop "$share_unit" 2>/dev/null || true
    rm -f .dev/suite-pilot/share-state.json
    echo 'Pilot share failed; rolled back' >&2; exit 1
    ;;
  stop) "$0" unshare; systemctl --user stop "$unit" ;;
  status) systemctl --user is-active "$unit"; python3 -c 'import json; print(json.load(open(".dev/suite-pilot/state.json"))["url"])' ;;
  *) echo 'Usage: suite-pilot.sh start|stop|status|share [--dry-run] [--hours N]|unshare|share-status'; exit 2 ;;
esac
