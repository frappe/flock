#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Some metering and stack reporter fixtures create temporary directories here.
mkdir -p .dev

# Integration files are every tests/*.test.ts that the unit manifest does not
# own. Deriving the list from scripts/test-unit.sh keeps the two suites a
# partition of the same set: a new test file joins integration automatically,
# and moving one to unit-tests only requires listing it there.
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

exec tsx --test --test-concurrency="${NODE_TEST_CONCURRENCY:-4}" --test-reporter=tap "${files[@]}"
