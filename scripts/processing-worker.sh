#!/usr/bin/env bash
# Optional processing worker under its own user service and cgroup.
set -euo pipefail
cd "$(dirname "$0")/.."
profile=${2:-dev}
case "$profile" in
  dev) data="$PWD/.dev/data"; control="http://127.0.0.1:${CONTROL_PORT:-8020}" ;;
  pilot) data="$PWD/.dev/suite-pilot/data"; control=http://127.0.0.1:18084 ;;
  *) echo 'Use dev or pilot' >&2; exit 2 ;;
esac
unit="flock-live-speech-$profile"
case "${1:-status}" in
  provision)
    [[ -d "$data" ]]
    (umask 077; mkdir -p "$data/processing-workers")
    (umask 077; set -o noclobber; [[ -f "$data/processing-workers/$profile" ]] ||
      openssl rand -hex 32 > "$data/processing-workers/$profile")
    ;;
  start)
    "${BASH_SOURCE[0]}" provision "$profile"
    systemctl --user is-active --quiet "$unit" && exit 0
    : "${STT_URL:?Set the speech gateway base URL}" "${STT_API_KEY_FILE:?Set the caption key file path}"
    systemd-run --user --quiet --collect --unit="$unit" --working-directory="$PWD" \
      --property=Restart=on-failure --property=RestartSec=1s --property=KillMode=control-group \
      env "PATH=$PATH" "FLOCK_PROCESSING_POOL=$profile" "CONTROL_URL=$control" \
      "FLOCK_PROCESSING_KEY_FILE=$data/processing-workers/$profile" "STT_URL=$STT_URL" \
      "STT_API_KEY_FILE=$STT_API_KEY_FILE" "STT_MODEL=${STT_MODEL:-}" "STT_LANGUAGE=${STT_LANGUAGE:-}" \
      "STT_BATCH_MODEL=${STT_BATCH_MODEL:-}" "FLOCK_CAPTION_MODE=${FLOCK_CAPTION_MODE:-}" \
      "FLOCK_CAPTION_DRAFT_MS=${FLOCK_CAPTION_DRAFT_MS:-}" "FLOCK_CAPTION_PROMPT=${FLOCK_CAPTION_PROMPT:-}" \
      "$(command -v node)" "$PWD/packages/live-speech/dist/index.js"
    ;;
  stop) systemctl --user stop "$unit" ;;
  status) systemctl --user is-active "$unit" ;;
  *) echo 'Usage: processing-worker.sh provision|start|stop|status [dev|pilot]' >&2; exit 2 ;;
esac
