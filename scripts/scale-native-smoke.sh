#!/usr/bin/env bash
set -euo pipefail
node_modules/.bin/tsx tests/load/native-host.ts > .dev/scale-batch-2/host.log 2>&1 &
host=$!
cleanup(){ status=$?;trap - EXIT; [[ -z ${publisher:-} ]] || kill "$publisher" 2>/dev/null || true; kill "$host" 2>/dev/null || true; wait || true; exit "$status"; }
trap cleanup EXIT
for _ in {1..100};do if curl -fsS http://127.0.0.1:7898/room > .dev/scale-batch-2/room;then break;fi;sleep .1;done
node tests/load/native-publisher.mjs > .dev/scale-batch-2/publisher.log 2>&1 &
publisher=$!
for _ in {1..200};do if rg -q PUBLISHER_READY .dev/scale-batch-2/publisher.log;then break;fi;sleep .1;done
.dev/scale-batch-2/receivers -room "$(cat .dev/scale-batch-2/room)" -n "${N:-1}" -hold 5s
