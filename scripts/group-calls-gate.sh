#!/usr/bin/env bash
# One complete attempt; retain every exit status, including failed steps.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
if [[ "${1:-}" == --list-known-intermittent ]]; then
  exec ./scripts/renewal-ab.py --list-known-intermittent
fi
attempt="${1:?Usage: group-calls-gate.sh 1|2}"
[[ "$attempt" == 1 || "$attempt" == 2 ]] || exit 2
prefix=${GROUP_GATE_PREFIX:-gate}
[[ "$prefix" == gate || "$prefix" == followup-gate ]] || exit 2
[[ ! -e ".dev/evidence/group-calls-artifacts/$prefix-$attempt-stack.log" ]] || { echo "Attempt $prefix-$attempt already has evidence; refusing overwrite"; exit 2; }
result=0
run() {
  local label="$1"; shift
  ./scripts/scale-evidence.sh ".dev/evidence/group-calls-artifacts/$prefix-$attempt-$label.log" "$@"
  local status=$?
  echo "$label EXIT=$status"
  [[ "$status" == 0 ]] || result=1
}
run known-intermittent ./scripts/renewal-ab.py --list-known-intermittent
./scripts/central-local.sh status || ./scripts/central-local.sh start
run stack ./scripts/check-stack.sh
run control ./scripts/control-bench.sh test
run build yarn build
run packages yarn test:packages
run node-first yarn test
run node-second yarn test
run metering-drain node scripts/wait-metering-drain.mjs
run browser env PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 RUN_AUTHORITY_FAULT=1 FLOCK_CENTRAL_LIVE=1 yarn test:browser
run firefox ./scripts/firefox-faults.sh
run recovery env PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 RUN_RECOVERY_CRASH=1 yarn test:browser tests/browser/recovery-crash.spec.ts
git checkout -- examples/*/package-lock.json
exit "$result"
