#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
profile="${2:-dev}"
case "$profile" in
  dev) data="$PWD/.dev/data"; port=8020 ;;
  pilot) data="$PWD/.dev/suite-pilot/data"; port=18084 ;;
  *) echo 'Expected dev or pilot'; exit 2 ;;
esac
unit="flock-recording-$profile"
case "${1:-status}" in
  start)
    (
      umask 077
      mkdir -p "$data/processing-workers" "$data/recordings" .dev/recording-renderer
      chmod 700 "$data/processing-workers" "$data/recordings" .dev/recording-renderer
      if [[ ! -f "$data/processing-workers/recording" ]]; then
        set -o noclobber
        openssl rand -hex 32 > "$data/processing-workers/recording"
      fi
    )
    node_modules/.bin/esbuild workers/recording/renderer.ts --bundle --format=iife --outfile=.dev/recording-renderer/renderer.js
    systemd-run --user --quiet --collect --unit="$unit" --working-directory="$PWD" \
      --property=CPUQuota=200% --property=MemoryMax=2G --property=Restart=on-failure \
      --property=TimeoutStopSec=12s --property=KillMode=control-group \
      env "PATH=$PATH" "FLOCK_DATA_DIR=$data" "CONTROL_URL=http://127.0.0.1:$port" \
        "FFMPEG_PATH=${FFMPEG_PATH:-$PWD/.dev/captions/bin/ffmpeg}" "FFPROBE_PATH=${FFPROBE_PATH:-$PWD/.dev/captions/bin/ffprobe}" \
        "FLOCK_RECORDING_RENDERERS_FILE=${FLOCK_RECORDING_RENDERERS_FILE:-}" \
        "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64" "$0" run "$profile"
    ;;
  run)
    TMPDIR=$(mktemp -d "/dev/shm/flock-recording-$profile.XXXXXX")
    export TMPDIR
    trap 'rmdir "$TMPDIR" 2>/dev/null || rm -rf -- "$TMPDIR"' EXIT
    flock --no-fork --nonblock "$FLOCK_DATA_DIR/recording-worker.lock" node_modules/.bin/tsx workers/recording/worker.ts &
    child=$!
    trap 'kill -TERM "$child" 2>/dev/null || true; wait "$child" || true; exit 0' INT TERM
    wait "$child"
    ;;
  status) systemctl --user is-active "$unit" ;;
  stop) systemctl --user stop "$unit" ;;
  *) echo 'Expected start, status or stop'; exit 2 ;;
esac
