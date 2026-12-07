#!/usr/bin/env bash
# Cold/warm CI media setup. Runs the independent setup jobs concurrently so the
# slowest one (native TURN build) overlaps the control bench and Node stack.
# GITHUB_ENV/GITHUB_PATH written by ci-control-setup.sh only apply to later
# workflow steps, so the caller starts the stack in its own step.
set -euo pipefail
cd "$(dirname "$0")/.."

work="${RUNNER_TEMP:-/tmp}/ci-media-setup"
rm -rf -- "$work"
mkdir -p "$work"

run_job() { # name command...
  local name="$1" status started
  shift
  started=$SECONDS
  if "$@" >"$work/$name.log" 2>&1; then
    printf '%s setup: %ss\n' "$name" "$((SECONDS - started))"
  else
    status=$?
    printf '%s setup failed after %ss\n' "$name" "$((SECONDS - started))" >&2
    cat -- "$work/$name.log" >&2
    return "$status"
  fi
}

media_setup() {
  # Mirrors scripts/install.sh through the verified mediasoup worker, then runs
  # the remaining independent setup jobs concurrently. A warm dependency cache
  # already has the installed tree and built worker, so skip both slow steps.
  export MEDIASOUP_WORKER_BIN="$PWD/node_modules/mediasoup/worker/out/Release/mediasoup-worker"
  if [[ "${CI_NODE_DEPS_CACHED:-0}" == 1 && -x "$MEDIASOUP_WORKER_BIN" && -d node_modules/.bin ]]; then
    printf 'node deps: cached\n'
  else
    ONNXRUNTIME_NODE_INSTALL=skip yarn install --frozen-lockfile --non-interactive --check-files
    ./scripts/fetch-mediasoup.sh
  fi

  node_setup() {
    # Build workspace packages once, then pack all five SDK tarballs and build
    # two-person, react-meeting, and vue-meeting concurrently (all three Browser
    # shards navigate to reactDemoOrigin, so skipping framework examples breaks
    # shards 1 and 2).
    yarn build
    node scripts/framework-examples.mjs
  }

  local pids=() names=() index failed=0
  run_job media-node node_setup &
  pids+=("$!")
  names+=(media-node)
  run_job captions python3 scripts/install-caption-decoder.py &
  pids+=("$!")
  names+=(captions)
  # Browser jobs need Chromium in the Playwright cache before the shard runs.
  # A restored cache normally has it; an unexpectedly empty one still installs.
  if [[ "${CI_SETUP_PLAYWRIGHT:-0}" == 1 ]]; then
    if [[ "${CI_PLAYWRIGHT_CACHED:-0}" == 1 ]] && compgen -G "${HOME}/.cache/ms-playwright/chromium-*" >/dev/null; then
      printf 'playwright setup: cached\n'
    else
      run_job playwright yarn playwright install chromium &
      pids+=("$!")
      names+=(playwright)
    fi
  fi
  for index in "${!pids[@]}"; do
    if ! wait "${pids[$index]}"; then
      printf '%s setup failed\n' "${names[$index]}" >&2
      failed=1
    fi
  done
  (( failed == 0 ))
}

pids=() names=()
run_job control bash scripts/ci-control-setup.sh &
pids+=("$!")
names+=(control)

if [[ -x .dev/turn/bin/turnserver ]]; then
  # Warm TURN cache restored by the workflow.
  printf 'turn setup: cached\n'
else
  (
    export TURN_USE_SYSTEM_OPENSSL=1
    export TURN_BUILD_PARENT="${TURN_BUILD_PARENT:-${RUNNER_TEMP:-/tmp}}"
    run_job turn ./scripts/build-coturn.sh
  ) &
  pids+=("$!")
  names+=(turn)
fi

run_job media media_setup &
pids+=("$!")
names+=(media)

failed=0
for index in "${!pids[@]}"; do
  if ! wait "${pids[$index]}"; then
    failed=1
  fi
done
(( failed == 0 )) || { echo 'Media stack setup failed; see the job logs above' >&2; exit 1; }
