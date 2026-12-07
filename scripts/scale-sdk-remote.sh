#!/usr/bin/env bash
set -euo pipefail
python3 scripts/scale-quiet.py
if ss -lntup | rg ':7898|:7899|:50109';then exit 1;fi
row_data=$(mktemp -d "$PWD/.dev/scale-batch-3/sdk.XXXXXX")
for name in fleet-secret turn-secret backend-alpha.json;do ln -s "$PWD/.dev/data/$name" "$row_data/$name";done
export FLOCK_DATA_DIR="$row_data"
printf 'ROW_DATA_DIR=%s\n' "$row_data"
export RTC_LISTEN_IP=172.16.0.2 RTC_ANNOUNCED_IP=103.48.90.246 PROBE_BIND=0.0.0.0
node_modules/.bin/tsx tests/load/native-host.ts > "$row_data/host.log" 2>&1 &
host=$!
cleanup(){ status=$?;trap - EXIT;kill "$host" 2>/dev/null || true;wait "$host" || true;cat "$row_data/host.log";if ss -lntup | rg ':7898|:7899|:50109';then echo OWNED_PORT_CLEANUP_FAILED;status=1;else echo NO_OWNED_PROBE_LISTENERS;fi;exit "$status"; }
trap cleanup EXIT
for _ in {1..100};do if curl -fsS http://127.0.0.1:7898/room > "$row_data/room";then break;fi;sleep .1;done
ss -lntup | rg ':7898|:7899|:50109'
tar -czf "$row_data/client.tgz" -C .dev/scale-batch-3 sdk-storm-client.cjs
sha256sum .dev/scale-batch-3/sdk-storm-client.cjs
ssh -F /dev/null -i ~/.ssh/runway-experiments-20261010 -o IdentitiesOnly=yes root@103.48.90.155 "SOURCE_SHA=$(git rev-parse HEAD) N=1000 ROOM=$(cat "$row_data/room") bash -c $(python3 -c 'import shlex;print(shlex.quote(open("scripts/scale-sdk-remote-host.sh").read()))')" < "$row_data/client.tgz"
