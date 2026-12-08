#!/usr/bin/env bash
# Install or upgrade Flock on Ubuntu 24.04 as systemd services. Run as root.
#   deploy/install.sh                 build the checkout this script is in
#   deploy/install.sh --ref v0.2.0    build a tag or branch of https://github.com/frappe/flock
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
NODE_VERSION=24.21.0
NODE_SHA256=fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6
UV_VERSION=0.12.19
UV_SHA256=23bf5552d220e0842b65c862097b2ebaeba0064b74eda5e565e77fd25969d8c8
YARN_VERSION=1.22.22
MARIADB_VERSION=11.8.6
MARIADB_SHA256=9367b26f63a7f4936acf914a987d15f37e2449ef568552b70d3c4ffa48896f8b
REDIS_VERSION=7.2.17
REDIS_SHA256=07c679c013fd82513299733bddf91999bbbc830351ec9ea985a533b09a595d76
FRAPPE_REVISION=1bb71e74436a8837b861082cd1b0a6e2901b496d
PYTHON_VERSION=3.14
PREFIX=${FLOCK_PREFIX:-/opt/flock}
STATE=${FLOCK_STATE:-/var/lib/flock}
ETC=${FLOCK_ETC:-/etc/flock}
REPO=${FLOCK_REPO:-https://github.com/frappe/flock.git}
VENDOR=$PREFIX/vendor
source_dir=$(dirname "$here") ref=""
while (($#)); do
  case "$1" in
    --source) source_dir=$2; shift 2 ;;
    --ref) ref=$2; shift 2 ;;
    *) echo "Usage: $0 [--source DIR | --ref GIT_REF]" >&2; exit 2 ;;
  esac
done

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'flock install: %s\n' "$*" >&2; exit 1; }
as_flock() { runuser -u flock -- "$@"; }

[[ $EUID == 0 ]] || die 'run as root'
[[ "$(uname -m)" == x86_64 ]] || die 'Flock needs an x86_64 host'
# shellcheck source=/dev/null
. /etc/os-release
[[ "$ID:$VERSION_ID" == ubuntu:24.04 ]] || echo "Warning: tested on Ubuntu 24.04, found $PRETTY_NAME" >&2

install -d -m 755 "$ETC"
if [[ ! -f "$ETC/flock.env" ]]; then
  install -m 640 "$here/flock.env.example" "$ETC/flock.env"
  die "wrote $ETC/flock.env; set PUBLIC_IP (and FLOCK_DOMAIN for HTTPS), then run this again"
fi
set -a
# shellcheck source=/dev/null
source "$ETC/flock.env"
set +a
[[ -n "${PUBLIC_IP:-}" ]] || die "set PUBLIC_IP in $ETC/flock.env"
[[ -z "${FLOCK_DOMAIN:-}" || -n "${LETSENCRYPT_EMAIL:-}" ]] || die 'FLOCK_DOMAIN needs LETSENCRYPT_EMAIL'

log 'Installing system packages'
packages=(build-essential pkg-config git curl ca-certificates xz-utils openssl perl libaio1t64 liburing2 libnuma1 libncurses6)
[[ -z "${FLOCK_DOMAIN:-}" ]] || packages+=(nginx libnginx-mod-stream certbot)
DEBIAN_FRONTEND=noninteractive apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${packages[@]}" >/dev/null
[[ -e /usr/lib/x86_64-linux-gnu/libaio.so.1 ]] || ln -s libaio.so.1t64 /usr/lib/x86_64-linux-gnu/libaio.so.1

id flock >/dev/null 2>&1 || useradd --system --home-dir "$STATE" --shell /usr/sbin/nologin flock
install -d -m 755 "$PREFIX" "$VENDOR" "$PREFIX/releases"
install -d -o flock -g flock -m 700 "$STATE" "$STATE/data" "$STATE/control" "$STATE/control/sites" \
  "$STATE/control/logs" "$STATE/mariadb" "$STATE/turn" "$STATE/run"

fetch() {
  local url=$1 digest=$2 out=$3
  curl --fail --silent --show-error --location --retry 3 "$url" --output "$out"
  printf '%s  %s\n' "$digest" "$out" | sha256sum --check --strict --quiet
}
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

log 'Installing pinned runtimes'
node_home=$VENDOR/node-$NODE_VERSION
if [[ ! -x "$node_home/bin/node" ]]; then
  fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" "$NODE_SHA256" "$stage/node.tar.xz"
  mkdir "$stage/node" && tar -xJf "$stage/node.tar.xz" -C "$stage/node" --strip-components 1
  mv -T "$stage/node" "$node_home"
fi
[[ -x "$node_home/bin/yarn" ]] || PATH="$node_home/bin:$PATH" npm install --global --silent "yarn@$YARN_VERSION"
uv_home=$VENDOR/uv-$UV_VERSION
if [[ ! -x "$uv_home/uv" ]]; then
  fetch "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-x86_64-unknown-linux-gnu.tar.gz" "$UV_SHA256" "$stage/uv.tar.gz"
  mkdir "$stage/uv" && tar -xzf "$stage/uv.tar.gz" -C "$stage/uv" --strip-components 1
  mv -T "$stage/uv" "$uv_home"
fi
mariadb_home=$VENDOR/mariadb-$MARIADB_VERSION
if [[ ! -x "$mariadb_home/bin/mariadbd" ]]; then
  name=mariadb-$MARIADB_VERSION-linux-systemd-x86_64
  fetch "https://archive.mariadb.org/mariadb-$MARIADB_VERSION/bintar-linux-systemd-x86_64/$name.tar.gz" "$MARIADB_SHA256" "$stage/mariadb.tar.gz"
  tar -xzf "$stage/mariadb.tar.gz" -C "$stage" --exclude='*/mariadb-test' --exclude='*/sql-bench'
  mv -T "$stage/$name" "$mariadb_home"
fi
redis_home=$VENDOR/redis-$REDIS_VERSION
if [[ ! -x "$redis_home/bin/redis-server" ]]; then
  fetch "https://download.redis.io/releases/redis-$REDIS_VERSION.tar.gz" "$REDIS_SHA256" "$stage/redis.tar.gz"
  tar -xzf "$stage/redis.tar.gz" -C "$stage"
  make -s -C "$stage/redis-$REDIS_VERSION/src" -j"$(nproc)" MALLOC=libc BUILD_TLS=no USE_SYSTEMD=no redis-server redis-cli >/dev/null
  install -d "$stage/redis-bin/bin"
  install "$stage/redis-$REDIS_VERSION/src/redis-server" "$stage/redis-$REDIS_VERSION/src/redis-cli" "$stage/redis-bin/bin/"
  mv -T "$stage/redis-bin" "$redis_home"
fi
for link in node:$node_home uv:$uv_home mariadb:$mariadb_home redis:$redis_home; do
  ln -sfn "${link#*:}" "$VENDOR/${link%%:*}"
done
export PATH="$node_home/bin:$uv_home:$mariadb_home/bin:$redis_home/bin:$PATH"
export UV_PYTHON_INSTALL_DIR=$VENDOR/python UV_PYTHON_PREFERENCE=only-managed UV_CACHE_DIR=$stage/uv-cache

log 'Building the release'
if [[ -n "$ref" ]]; then
  git clone --quiet --depth 1 --branch "$ref" "$REPO" "$stage/src"
else
  source_git() { git -c safe.directory="$source_dir" -C "$source_dir" "$@"; }
  source_git rev-parse --git-dir >/dev/null 2>&1 || die "$source_dir is not a Flock checkout"
  git -c safe.directory="$source_dir" -c safe.directory="$source_dir/.git" clone --quiet --no-local "$source_dir" "$stage/src"
  git -C "$stage/src" checkout --quiet --detach "$(source_git rev-parse HEAD)"
fi
commit=$(git -C "$stage/src" rev-parse --short=12 HEAD)
version=$(git -C "$stage/src" describe --tags --always 2>/dev/null || echo "$commit")
release=$PREFIX/releases/$version-$commit
if [[ ! -f "$release/.complete" ]]; then
  rm -rf -- "$release"
  mv -T "$stage/src" "$release"
  (
    cd "$release"
    export MEDIASOUP_WORKER_BIN=$release/node_modules/mediasoup/worker/out/Release/mediasoup-worker
    ONNXRUNTIME_NODE_INSTALL=skip yarn install --frozen-lockfile --non-interactive --silent
    ./scripts/fetch-mediasoup.sh
    yarn --silent build
    TURN_INSTALL_PREFIX=$release/.turn TURN_BUILD_PARENT=$stage ./scripts/build-coturn.sh >"$stage/coturn.log" 2>&1 ||
      { tail -n 40 "$stage/coturn.log" >&2; exit 1; }
    install -d .control/apps
    git -C .control/apps clone --quiet --filter=blob:none --no-checkout https://github.com/frappe/frappe.git frappe
    git -C .control/apps/frappe checkout --quiet --detach "$FRAPPE_REVISION"
    ln -sfn ../../apps/flock_control .control/apps/flock_control
    uv venv --quiet --python "$PYTHON_VERSION" .control/env
    MYSQLCLIENT_CFLAGS="$(mariadb_config --cflags)" \
      MYSQLCLIENT_LDFLAGS="$(mariadb_config --libs) -Wl,-rpath,$mariadb_home/lib" \
      uv pip install --quiet --python .control/env/bin/python \
      -e .control/apps/frappe -e apps/flock_control -r scripts/control-requirements.lock
    rm -rf .dev/sources
  )
  chown -R root:root "$release"
  chmod -R go-w "$release"
  touch "$release/.complete"
fi
echo "Release $version ($commit) at $release"

configure_nginx() {
local port=${SERVER_PORT:-7880} turn_tls=${TURN_TLS_PORT:-5349} webroot=/var/www/flock-acme listen domain
local domains=("$FLOCK_DOMAIN")
[[ -z "${FLOCK_TURN_DOMAIN:-}" ]] || domains+=("$FLOCK_TURN_DOMAIN")
install -d -m 755 "$webroot"
rm -f /etc/nginx/sites-enabled/default

cat >/etc/nginx/sites-available/flock-http <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name ${domains[*]};
    location /.well-known/acme-challenge/ { root $webroot; }
    location / { return 301 https://\$host\$request_uri; }
}
EOF
ln -sfn /etc/nginx/sites-available/flock-http /etc/nginx/sites-enabled/flock-http
nginx -t -q
systemctl reload-or-restart nginx

cat >"$ETC/renew-hook" <<EOF
#!/bin/sh
set -e
install -d -o flock -g flock -m 700 $STATE/turn/tls
install -o flock -g flock -m 600 /etc/letsencrypt/live/flock/fullchain.pem $STATE/turn/tls/cert.pem
install -o flock -g flock -m 600 /etc/letsencrypt/live/flock/privkey.pem $STATE/turn/tls/key.pem
systemctl reload nginx || true
pkill -USR2 -u flock -x turnserver || true
EOF
chmod 755 "$ETC/renew-hook"
local domain_args=()
for domain in "${domains[@]}"; do domain_args+=(-d "$domain"); done
certbot certonly --webroot -w "$webroot" --cert-name flock "${domain_args[@]}" --non-interactive --agree-tos \
  -m "$LETSENCRYPT_EMAIL" --keep-until-expiring --expand --deploy-hook "$ETC/renew-hook"
"$ETC/renew-hook"

if [[ -n "${FLOCK_TURN_DOMAIN:-}" ]]; then
  listen="listen 127.0.0.1:8443 ssl;"
  cat >/etc/nginx/flock-stream.conf <<EOF
stream {
    map \$ssl_preread_server_name \$flock_upstream {
        $FLOCK_TURN_DOMAIN 127.0.0.1:$turn_tls;
        default 127.0.0.1:8443;
    }
    server {
        listen 443;
        listen [::]:443;
        ssl_preread on;
        proxy_pass \$flock_upstream;
    }
}
EOF
  grep -q 'include /etc/nginx/flock-stream.conf;' /etc/nginx/nginx.conf ||
    printf '\ninclude /etc/nginx/flock-stream.conf;\n' >>/etc/nginx/nginx.conf
else
  listen="listen 443 ssl; listen [::]:443 ssl;"
  rm -f /etc/nginx/flock-stream.conf
  sed -i '/include \/etc\/nginx\/flock-stream.conf;/d' /etc/nginx/nginx.conf
fi

cat >/etc/nginx/sites-available/flock <<EOF
map \$http_upgrade \$flock_connection {
    default upgrade;
    '' close;
}
server {
    $listen
    http2 on;
    server_name $FLOCK_DOMAIN;
    ssl_certificate /etc/letsencrypt/live/flock/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/flock/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    client_max_body_size 1m;
    location / {
        proxy_pass http://127.0.0.1:$port;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$flock_connection;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
EOF
ln -sfn /etc/nginx/sites-available/flock /etc/nginx/sites-enabled/flock
nginx -t -q
systemctl reload-or-restart nginx
}

render() {
  sed -e "s|@PREFIX@|$PREFIX|g" -e "s|@STATE@|$STATE|g" -e "s|@ETC@|$ETC|g" "$1"
}

log 'Writing service configuration'
pool=${CONTROL_DB_BUFFER_POOL_SIZE:-512M} pool_max=${CONTROL_DB_BUFFER_POOL_MAX:-2G}
cat >"$ETC/mariadb.cnf" <<EOF
[mysqld]
basedir=$VENDOR/mariadb
datadir=$STATE/mariadb
socket=$STATE/run/mariadb.sock
pid-file=$STATE/run/mariadb.pid
port=3320
bind-address=127.0.0.1
character-set-server=utf8mb4
collation-server=utf8mb4_unicode_ci
innodb-flush-log-at-trx-commit=1
innodb-buffer-pool-size=$pool
innodb-buffer-pool-size-max=$pool_max

[client]
socket=$STATE/run/mariadb.sock
port=3320
EOF
chmod 644 "$ETC/mariadb.cnf"
install -m 755 "$here/flockctl" /usr/local/sbin/flockctl
for unit in "$here"/systemd/*; do
  render "$unit" >"/etc/systemd/system/$(basename "$unit")"
done
systemctl daemon-reload

previous=$(readlink "$PREFIX/current" 2>/dev/null || true)
if [[ "$previous" != "$release" ]]; then
  [[ -z "$previous" ]] || ln -sfn "$previous" "$PREFIX/previous"
  ln -sfn "$release" "$PREFIX/current.new" && mv -T "$PREFIX/current.new" "$PREFIX/current"
fi
ln -sfn "$PREFIX/current/.control/apps" "$STATE/control/apps"
ln -sfn "$PREFIX/current/.control/env" "$STATE/control/env"

if [[ ! -d "$STATE/mariadb/mysql" ]]; then
  log 'Initialising the control database'
  "$VENDOR/mariadb/scripts/mariadb-install-db" --defaults-file="$ETC/mariadb.cnf" --user=flock \
    --auth-root-authentication-method=normal >"$STATE/control/logs/db-init.log" 2>&1
fi
systemctl enable --now flock-mariadb.service flock-redis.service >/dev/null
db_root() {
  local password=""
  [[ ! -f "$ETC/mariadb-root-password" ]] || password=$(cat "$ETC/mariadb-root-password")
  MYSQL_PWD=$password "$1" --defaults-file="$ETC/mariadb.cnf" --user=root "${@:2}"
}
for _ in {1..150}; do db_root mariadb-admin ping >/dev/null 2>&1 && break; sleep .2; done
db_root mariadb-admin ping >/dev/null || die 'MariaDB did not start; see journalctl -u flock-mariadb'
if [[ ! -f "$ETC/mariadb-root-password" ]]; then
  password=$(openssl rand -hex 32)
  db_root mariadb -e "ALTER USER 'root'@'localhost' IDENTIFIED BY '$password'"
  (umask 077; printf '%s\n' "$password" >"$ETC/mariadb-root-password")
fi

sites=$STATE/control/sites
printf 'frappe\nflock_control\n' >"$sites/apps.txt"
if [[ ! -f "$sites/control.localhost/site_config.json" ]]; then
  log 'Creating the control site'
  printf '{"redis_cache":"redis://127.0.0.1:13320","redis_queue":"redis://127.0.0.1:13320","root_password":"%s"}\n' \
    "$(cat "$ETC/mariadb-root-password")" >"$sites/common_site_config.json"
  chown flock:flock "$sites/common_site_config.json" "$sites/apps.txt"
  chmod 600 "$sites/common_site_config.json"
  (cd "$sites" && as_flock "$STATE/control/env/bin/python" -m frappe.utils.bench_helper frappe new-site control.localhost \
    --db-host 127.0.0.1 --db-port 3320 --db-root-username root --admin-password "$(openssl rand -hex 32)" \
    --install-app flock_control >"$STATE/control/logs/new-site.log" 2>&1) || { tail -n 40 "$STATE/control/logs/new-site.log" >&2; exit 1; }
fi
printf '{"redis_cache":"redis://127.0.0.1:13320","redis_queue":"redis://127.0.0.1:13320"}\n' >"$sites/common_site_config.json"
chown flock:flock "$sites/common_site_config.json" "$sites/apps.txt"
chmod 600 "$sites/common_site_config.json"

if [[ -n "${FLOCK_DOMAIN:-}" ]]; then
  log 'Configuring nginx and TLS'
  configure_nginx
fi

log 'Starting Flock'
/usr/local/sbin/flockctl migrate
systemctl enable flock.target >/dev/null
systemctl restart flock-control.service
systemctl restart flock-turn.service flock-gateway.service
/usr/local/sbin/flockctl wait
echo
echo "Flock $version is running."
if [[ -n "${FLOCK_DOMAIN:-}" ]]; then echo "Gateway: https://$FLOCK_DOMAIN"; else echo "Gateway: http://$PUBLIC_IP:${SERVER_PORT:-7880}"; fi
echo 'Create a project with: flockctl project create <name>'
