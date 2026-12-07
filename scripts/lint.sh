#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/node_modules/.bin:$PATH"

git ls-files -z '*.ts' '*.tsx' '*.mts' '*.cts' '*.js' '*.jsx' '*.mjs' '*.cjs' ':!tools/oxlint/anti-slop/**' | xargs -0 -r oxlint --type-aware --deny-warnings
git ls-files -z '*.py' | xargs -0 -r ruff check
node .github/scripts/comment-policy.mjs check
node .github/scripts/type-policy.mjs
node .github/scripts/check-boundaries.mjs
if command -v shellcheck >/dev/null 2>&1 || [[ "${CI:-}" == "true" ]]; then
  git ls-files -z '*.sh' | xargs -0 -r shellcheck --severity=warning
fi
