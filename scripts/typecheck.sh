#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

bun_bin=$(node scripts/bun-tool.mjs)
if [[ -n "$bun_bin" ]]; then
  exec "$bun_bin" check -p tsconfig.typecheck.json
else
  exec node_modules/.bin/tsc -p tsconfig.typecheck.json
fi
