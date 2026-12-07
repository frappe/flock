#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
SOURCE_SHA="$(git rev-parse HEAD)"
export SOURCE_SHA
for N in ${SCALE_COUNTS:-2 25 100 250 500 1000}; do
  export N
  node tests/load/rtp.mjs
 done
