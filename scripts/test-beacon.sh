#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=26.8.76.5
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) arch=amd64 digest=a70cda8c2658c5ea5eb3f4958e10b3bd17eab692c137adb60969261dd149ced0 ;;
  Linux:aarch64) arch=arm64 digest=5a7078cb0149879cd7e08dd86cf49fabbc0c23a909ce0d2c19dc5e72870707d9 ;;
  *) echo 'The pinned ClickHouse requires Linux on x64 or ARM64.' >&2; exit 1 ;;
esac
export CLICKHOUSE_BIN=$PWD/.dev/clickhouse/$version/clickhouse
if [[ ! -x "$CLICKHOUSE_BIN" ]]; then
  mkdir -p "$(dirname "$CLICKHOUSE_BIN")"
  stage=$(mktemp -d .dev/clickhouse/stage.XXXXXXXX)
  trap 'rm -rf -- "$stage"' EXIT
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 30 --max-time 900 --output "$stage/clickhouse.tgz" \
    "https://github.com/ClickHouse/ClickHouse/releases/download/v$version-lts/clickhouse-common-static-$version-$arch.tgz"
  sha256sum --check --strict --quiet <<<"$digest  $stage/clickhouse.tgz"
  tar -xzf "$stage/clickhouse.tgz" -C "$stage" "clickhouse-common-static-$version/usr/bin/clickhouse"
  mv "$stage/clickhouse-common-static-$version/usr/bin/clickhouse" "$CLICKHOUSE_BIN"
  rm -rf -- "$stage"
  trap - EXIT
fi
node_modules/.bin/tsx --test --test-reporter=spec tests/beacon/*.test.ts
