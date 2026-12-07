#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/node_modules/.bin:$PATH"

git ls-files -z '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' | xargs -0 -r oxlint --deny-warnings
git ls-files -z '*.py' | xargs -0 -r ruff check --target-version py314 --select E9,F63,F7,F82
node .github/scripts/comment-policy.mjs check
node .github/scripts/check-boundaries.mjs
if command -v shellcheck >/dev/null 2>&1 || [[ "${CI:-}" == "true" ]]; then
  git ls-files -z '*.sh' | xargs -0 -r shellcheck --severity=warning
fi
