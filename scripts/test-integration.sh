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

mapfile -t files < <(node scripts/integration-shard.mjs "${1:-1/1}" "${files[@]}")
[[ ${#files[@]} -gt 0 ]] || { echo "Shard ${1:-1/1} has no integration test files" >&2; exit 1; }

exec tsx --test --test-concurrency="${NODE_TEST_CONCURRENCY:-4}" --test-reporter=tap "${files[@]}"
