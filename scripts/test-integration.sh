#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p .dev

mapfile -t unit < <(grep -oE 'tests/[A-Za-z0-9._-]+\.test\.ts' scripts/test-unit.sh | sort -u)
declare -A is_unit=()
for file in "${unit[@]}"; do
  is_unit["$file"]=1
done

files=()
for file in tests/*.test.ts; do
  [[ -n "${is_unit[$file]:-}" ]] || files+=("$file")
done

if [[ ${#files[@]} -eq 0 ]]; then
  echo "No integration test files found" >&2
  exit 1
fi

selected=$(node scripts/integration-shard.mjs "$@" -- "${files[@]}")
[[ -n "$selected" ]] || { echo "No integration test files in shard $*" >&2; exit 1; }
mapfile -t files <<<"$selected"

exec tsx --test --test-concurrency="${NODE_TEST_CONCURRENCY:-4}" --test-reporter=tap "${files[@]}"
