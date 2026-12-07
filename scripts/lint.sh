#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

git ls-files -z '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' | xargs -0 -r oxlint --deny-warnings
git ls-files -z '*.py' | xargs -0 -r ruff check --target-version py314 --select E9,F63,F7,F82
node .github/scripts/comment-policy.mjs check
