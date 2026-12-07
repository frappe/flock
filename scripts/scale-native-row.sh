#!/usr/bin/env bash
set -euo pipefail
if [[ ${NON_MEASUREMENT_SMOKE:-0} == 1 ]];then
 [[ ${N:-1} -le 2 ]] || { echo "Smoke limited to two receivers";exit 2; }
 echo NON_MEASUREMENT_SMOKE_COMPETING_WORKLOAD_ALLOWED
else
 python3 scripts/scale-quiet.py
fi
ss -lntup | rg ':7898|:7899|:50109' && exit 1
# Each row owns a fresh execution/spool; retain it locally for pending usage evidence.
row_data=$(mktemp -d "$PWD/.dev/scale-batch-2/run.XXXXXX")
for name in fleet-secret turn-secret backend-alpha.json;do ln -s "$PWD/.dev/data/$name" "$row_data/$name";done
export FLOCK_DATA_DIR="$row_data"
printf 'ROW_DATA_DIR=%s\n' "$row_data"
: > .dev/scale-batch-2/host.log
: > .dev/scale-batch-2/publisher.log
export RTC_LISTEN_IP=172.16.0.2 RTC_ANNOUNCED_IP=103.48.90.246 PROBE_BIND=0.0.0.0 SCALE_TRACE=1 DEBUG='mediasoup:ERROR:*' PUBLISHER_URL=http://127.0.0.1:7898
# Bind only the owned probe HTTP port; the gateway stays on loopback.
# native-host explicitly accepts only loopback and the named generator.
node_modules/.bin/tsx tests/load/native-host.ts > .dev/scale-batch-2/host.log 2>&1 &
host=$!
cleanup(){ status=$?;trap - EXIT;[[ -z ${publisher:-} ]] || kill "$publisher" 2>/dev/null || true;kill "$host" 2>/dev/null || true;wait || true;rm -f .dev/scale-batch-2/remote-input.tgz;cat .dev/scale-batch-2/host.log;cat .dev/scale-batch-2/publisher.log;ss -lntup | rg ':7898|:7899|:50109' || true;cat /proc/net/{dev,snmp};exit "$status"; }
trap cleanup EXIT
for _ in {1..100};do if curl -fsS http://172.16.0.2:7898/room > .dev/scale-batch-2/room;then break;fi;sleep .1;done
kill -0 "$host"
curl -fsS http://172.16.0.2:7898/room > .dev/scale-batch-2/room
ss -lntup | rg ':7898|:7899|:50109'
PUBLISHERS=$(( ${PUBLISHERS:-1} - ${REMOTE_PUBLISHERS:-0} )) node tests/load/native-publisher.mjs > .dev/scale-batch-2/publisher.log 2>&1 &
publisher=$!
for _ in {1..200};do if rg -q PUBLISHER_READY .dev/scale-batch-2/publisher.log;then break;fi;sleep .1;done
rg PUBLISHER_READY .dev/scale-batch-2/publisher.log
# Upload only the executable and the pinned browser adapter for the remote publisher.
archive=.dev/scale-batch-2/remote-input.tgz
tar -czf "$archive" .dev/scale-batch-2/receivers node_modules/playwright node_modules/playwright-core tests/load/native-publisher.mjs tests/load/native-publisher-proxy.mjs
ssh -F /dev/null -i ~/.ssh/runway-experiments-20261010 -o IdentitiesOnly=yes root@103.48.90.155 "SOURCE_SHA=$(git rev-parse HEAD) N=${N:-100} BURST=${BURST:-20} REMOTE_PUBLISHERS=${REMOTE_PUBLISHERS:-0} ROOM=$(cat .dev/scale-batch-2/room) bash -c $(python3 -c 'import shlex;print(shlex.quote(open("scripts/scale-native-remote.sh").read()))')" < "$archive"
