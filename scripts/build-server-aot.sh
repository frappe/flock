#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

bun_bin=$(node --input-type=module -e "import {findBun} from './scripts/bun-tool.mjs'; process.stdout.write(findBun() ?? '');")
if [[ -z "$bun_bin" ]]; then
  echo 'Bun 1.5+ is required for scripts/build-server-aot.sh' >&2
  exit 1
fi

node scripts/verify-mediasoup-bindings.cjs node_modules/mediasoup

OUT="${1:-.dev/bin/flock-server}"
mkdir -p "$(dirname "$OUT")"

exec "$bun_bin" compile --trim \
  packages/server/src/index.ts \
  scripts/mediasoup-gateway-heartbeat.cjs \
  packages/server/src/metering/spool-worker.ts \
  --outfile="$OUT"
