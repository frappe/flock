#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# The npm package supplies dependencies and package metadata. Its postinstall
# skips the upstream worker when the verified worker path is supplied.
export MEDIASOUP_WORKER_BIN="$PWD/node_modules/mediasoup/worker/out/Release/mediasoup-worker"
# Refill a package moved aside after the bindings verification failed.
ONNXRUNTIME_NODE_INSTALL=skip yarn install --frozen-lockfile --non-interactive --check-files
./scripts/fetch-mediasoup.sh
yarn setup

if [[ -z "${CI:-}" ]] && command -v pre-commit >/dev/null 2>&1 && git rev-parse --git-dir >/dev/null 2>&1; then
  pre-commit install --allow-missing-config
fi
