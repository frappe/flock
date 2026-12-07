#!/usr/bin/env bash
set -euxo pipefail
mkdir -p .dev/scale-batch-1
node_modules/.bin/esbuild tests/load/webrtc-browser.js --bundle --format=esm --outfile=.dev/scale-batch-1/probe.js
tar -czf .dev/scale-batch-1/generator.tgz node_modules/playwright node_modules/playwright-core tests/load/webrtc-generator.mjs
.dev/control-bench/env/bin/python scripts/scale-db-evidence.py
node_modules/.bin/tsx tests/load/webrtc-host.ts &
host_pid=$!
cleanup(){ status=$?;trap - EXIT;.dev/control-bench/env/bin/python scripts/scale-db-evidence.py;kill "$host_pid" || true;wait "$host_pid" || true;rm -f .dev/scale-batch-1/generator.tgz;exit "$status"; }
trap cleanup EXIT
for _ in {1..100}; do if curl -fsS http://127.0.0.1:7898/ >/dev/null;then break;fi;sleep .1;done
# The only remotely forwarded listeners are Flock's test HTTP and ICE TCP ports.
ssh -F /dev/null -i /home/t3code/.ssh/runway-experiments-20261010 -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -R 17898:127.0.0.1:7898 -R 50109:127.0.0.1:50109 root@103.48.90.155 "SOURCE_SHA=$(git rev-parse HEAD) COUNTS='${COUNTS:-100 250 500 1000}' bash -c $(python3 -c 'import shlex;print(shlex.quote(open("scripts/scale-webrtc-remote.sh").read()))')" < .dev/scale-batch-1/generator.tgz
