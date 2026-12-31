#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

clean=.dev/ci-clean-control
case "${1:-}" in
  keep)
    [[ ! -e .dev/control-bench/mariadb.pid ]] || { echo 'Stop Control before copying its database' >&2; exit 1; }
    mkdir "$clean"
    cp -a .dev/control-bench/mariadb .dev/data "$clean/"
    ;;
  restore)
    [[ -d "$clean/mariadb" && -d "$clean/data" ]] || { echo 'No clean control database was kept' >&2; exit 1; }
    ./scripts/control-bench.sh stop
    rm -rf .dev/control-bench/mariadb .dev/data
    mv "$clean/mariadb" .dev/control-bench/mariadb
    mv "$clean/data" .dev/data
    rmdir "$clean"
    ./scripts/control-bench.sh start
    ;;
  *) echo 'Usage: ci-control-database.sh keep|restore' >&2; exit 2 ;;
esac
