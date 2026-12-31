#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

bench="$PWD/.dev/control-bench"
[[ -f "$bench/sites/control.localhost/.installed" ]] || command -v uv >/dev/null || { echo 'Install uv before starting the CI control bench.' >&2; exit 1; }

vendor="$PWD/.dev/ci-control"
mkdir -p "$vendor"
stage=$(mktemp -d "$vendor/install.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
export UV_PYTHON_INSTALL_DIR="$vendor/uv-python"
export UV_PYTHON_PREFERENCE=only-managed

download() {
  local url="$1" digest="$2" archive="$3"
  if command -v aria2c >/dev/null 2>&1; then
    if ! aria2c --quiet=true --max-connection-per-server=16 --split=16 --min-split-size=1M \
      --allow-overwrite=true --max-tries=3 -d "$(dirname "$archive")" -o "$(basename "$archive")" "$url"; then
      rm -f -- "$archive" "$archive.aria2"
      curl --fail --silent --show-error --location --retry 3 "$url" --output "$archive"
    fi
  else
    curl --fail --silent --show-error --location --retry 3 "$url" --output "$archive"
  fi
  printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --strict
}

mariadb_version=11.8.6
mariadb="mariadb-$mariadb_version-linux-systemd-x86_64"
export CONTROL_MARIADB_HOME="$vendor/$mariadb"
install_mariadb() {
  download "https://archive.mariadb.org/mariadb-$mariadb_version/bintar-linux-systemd-x86_64/$mariadb.tar.gz" \
    9367b26f63a7f4936acf914a987d15f37e2449ef568552b70d3c4ffa48896f8b "$stage/mariadb.tar.gz"
  tar -xzf "$stage/mariadb.tar.gz" -C "$stage" --exclude='*/mariadb-test' --exclude='*/sql-bench'
  rm -- "$stage/mariadb.tar.gz"
  mv -T "$stage/$mariadb" "$CONTROL_MARIADB_HOME"
}

redis='redis-7.2.17'
redis_home="$vendor/$redis"
install_redis() {
  download "https://download.redis.io/releases/$redis.tar.gz" \
    07c679c013fd82513299733bddf91999bbbc830351ec9ea985a533b09a595d76 "$stage/redis.tar.gz"
  tar -xzf "$stage/redis.tar.gz" -C "$stage"
  make -s -C "$stage/$redis/src" -j"$(nproc 2>/dev/null || echo 4)" MALLOC=libc OPTIMIZATION=-O2 BUILD_TLS=no USE_SYSTEMD=no redis-server redis-cli
  mkdir -p "$stage/redis-bin/bin"
  install "$stage/$redis/src/redis-server" "$stage/$redis/src/redis-cli" "$stage/redis-bin/bin/"
  mv -T "$stage/redis-bin" "$redis_home"
}

pids=() labels=()
if [[ ! -x "$CONTROL_MARIADB_HOME/bin/mariadbd" ]]; then
  install_mariadb &
  pids+=("$!")
  labels+=('MariaDB vendor')
fi
if [[ ! -x "$redis_home/bin/redis-server" ]]; then
  install_redis &
  pids+=("$!")
  labels+=('Redis vendor')
fi
failed=0
for index in "${!pids[@]}"; do
  if ! wait "${pids[$index]}"; then
    printf '%s setup failed\n' "${labels[$index]}" >&2
    failed=1
  fi
done
(( failed == 0 )) || exit 1

export PATH="$redis_home/bin:$PATH"
export FLOCK_CONTROL_SERVICE=1
export CONTROL_DB_BUFFER_POOL_SIZE=256M CONTROL_DB_BUFFER_POOL_MAX=256M
# mysqlclient builds against the headers and shared library bundled with MariaDB.
MYSQLCLIENT_CFLAGS="$("$CONTROL_MARIADB_HOME/bin/mariadb_config" --cflags)"
export MYSQLCLIENT_CFLAGS
MYSQLCLIENT_LDFLAGS="$("$CONTROL_MARIADB_HOME/bin/mariadb_config" --libs) -Wl,-rpath,$CONTROL_MARIADB_HOME/lib"
export MYSQLCLIENT_LDFLAGS
./scripts/control-bench.sh start

data_dir="${FLOCK_DATA_DIR:-$PWD/.dev/data}"
printf 'header = "Authorization: Bearer %s"\n' "$(tr -d '\r\n' < "$data_dir/fleet-secret")" | \
  curl --fail --silent --show-error --retry 10 --retry-connrefused --retry-delay 1 --max-time 10 \
    -K - --header 'X-Flock-Protocol: 1' \
    --data '{}' "http://127.0.0.1:${CONTROL_PORT:-8020}/internal/v1/health" >/dev/null

if [[ "${CI_CONTROL_STOP_AFTER_INIT:-0}" == 1 ]]; then
  ./scripts/control-bench.sh stop
  rm -f "$bench"/*.pid "$bench"/*.sock "$bench"/logs/*

  rm -rf -- "$CONTROL_MARIADB_HOME/include" "$CONTROL_MARIADB_HOME/man" \
    "$CONTROL_MARIADB_HOME/mysql-test" "$CONTROL_MARIADB_HOME/sql-bench" \
    "$CONTROL_MARIADB_HOME/support-files"
  rm -f -- "$CONTROL_MARIADB_HOME/lib/"*.a "$CONTROL_MARIADB_HOME/lib/plugin/"*.a
  mariadb_keep_bins='mariadbd mysqld mariadb mysql mariadb-admin mysqladmin mariadb-install-db mysql_install_db mariadb_config mysql_config my_print_defaults resolveip mariadb-upgrade mysql_upgrade mariadb-check mysqlcheck'
  for entry in "$CONTROL_MARIADB_HOME/bin"/*; do
    case " $mariadb_keep_bins " in
      *" ${entry##*/} "*) ;;
      *) rm -rf -- "$entry" ;;
    esac
  done
  rm -f -- \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_rocksdb.so" \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_mroonga.so" \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_spider.so" \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_connect.so" \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_oqgraph.so" \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_s3.so" \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_sphinx.so" \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_federated"*.so \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_archive.so" \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_blackhole.so" \
    "$CONTROL_MARIADB_HOME/lib/plugin/ha_example.so"
  if command -v strip >/dev/null 2>&1; then
    strip --strip-unneeded "$CONTROL_MARIADB_HOME/bin/mariadbd" "$CONTROL_MARIADB_HOME/bin/mariadb" 2>/dev/null || true
  fi
  find "$bench/env" -name '*.a' -delete
  for package in "$bench/env/lib/python3.14/site-packages"/{lancedb,pyarrow,litellm,googleapiclient,typst,cv2,opencv_python_headless.libs,onnxruntime,_duckdb.*.so,plutoprint.libs,rapidocr,jedi}; do
    rm -rf -- "$package"
  done
fi

if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf 'CONTROL_MARIADB_HOME=%s\nFLOCK_CONTROL_SERVICE=%s\nUV_PYTHON_INSTALL_DIR=%s\nUV_PYTHON_PREFERENCE=%s\n' \
    "$CONTROL_MARIADB_HOME" "$FLOCK_CONTROL_SERVICE" "$UV_PYTHON_INSTALL_DIR" "$UV_PYTHON_PREFERENCE" >>"$GITHUB_ENV"
fi
if [[ -n "${GITHUB_PATH:-}" ]]; then
  # The TURN supervisor uses Python's timerfd API, including in media jobs.
  printf '%s\n' "$redis_home/bin" "$PWD/.dev/control-bench/env/bin" >>"$GITHUB_PATH"
fi
