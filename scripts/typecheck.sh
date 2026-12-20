#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

bun_bin=$(node --input-type=module -e "import {findBun} from './scripts/bun-tool.mjs'; process.stdout.write(findBun() ?? '');")
if [[ -n "$bun_bin" ]]; then
  exec "$bun_bin" check -p tsconfig.typecheck.json
else
  exec node_modules/.bin/tsc -p tsconfig.typecheck.json
fi
