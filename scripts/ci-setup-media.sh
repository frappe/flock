#!/usr/bin/env bash
# Cold/warm CI media setup: independent jobs run concurrently so the native TURN
# build overlaps the control bench and Node stack. GITHUB_ENV/GITHUB_PATH from
# ci-control-setup.sh only apply to later steps, so the caller starts the stack.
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
  # Mirrors scripts/install.sh through the verified mediasoup worker; a warm
  # dependency cache already has the installed tree and built worker.
  export MEDIASOUP_WORKER_BIN="$PWD/node_modules/mediasoup/worker/out/Release/mediasoup-worker"
  if [[ "${CI_NODE_DEPS_CACHED:-0}" == 1 && -x "$MEDIASOUP_WORKER_BIN" && -d node_modules/.bin ]]; then
    printf 'node deps: cached\n'
  else
    ONNXRUNTIME_NODE_INSTALL=skip yarn install --frozen-lockfile --non-interactive --check-files
    ./scripts/fetch-mediasoup.sh
  fi

  node_setup() {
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
  # A restored cache normally has Chromium; an unexpectedly empty one installs.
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
