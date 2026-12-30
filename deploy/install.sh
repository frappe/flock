#!/usr/bin/env bash
# Install or upgrade Flock on Ubuntu 24.04 or 26.04 as systemd services. Run as root.
#   deploy/install.sh                 build the checkout or unpacked source tree this script is in
#   deploy/install.sh --ref v0.2.0    build a tag, branch or commit of https://github.com/frappe/flock
#   deploy/install.sh --role ROLE     install only the control, media or tern part; later runs remember it
#   deploy/install.sh --activate DIR  switch back to an already built release (used by flockctl rollback)
set -euo pipefail
umask 022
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
source_dir=$(dirname "$here") ref="" activate="" role="" drain=0 drain_timeout=300
while (($#)); do
  case "$1" in
    --source) source_dir=${2:?--source requires DIR}; shift 2 ;;
    --ref) ref=${2:?--ref requires GIT_REF}; shift 2 ;;
    --role) role=${2:?--role requires control, media or tern}; shift 2 ;;
    --activate) activate=${2:?--activate requires RELEASE_DIR}; shift 2 ;;
    --drain) drain=1; shift ;;
    --drain-timeout) drain=1; drain_timeout=${2:?--drain-timeout requires SECONDS}; shift 2 ;;
    *) echo "Usage: $0 [--source DIR | --ref GIT_REF | --activate RELEASE_DIR] [--role control|media|tern] [--drain] [--drain-timeout SECONDS]" >&2; exit 2 ;;
  esac
done
[[ "$drain_timeout" =~ ^[1-9][0-9]*$ ]] || { echo 'flock install: --drain-timeout must be a positive integer' >&2; exit 2; }

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'flock install: %s\n' "$*" >&2; exit 1; }
as_flock() { runuser -u flock -- "$@"; }
write_as_flock() { as_flock sh -c 'umask 077; cat >"$1"' sh "$1"; }

[[ $EUID == 0 ]] || die 'run as root'
[[ "$(uname -m)" == x86_64 ]] || die 'Flock needs an x86_64 host'
# shellcheck source=/dev/null
. /etc/os-release
[[ "$ID:$VERSION_ID" =~ ^ubuntu:(24|26)\.04$ ]] || echo "Warning: tested on Ubuntu 24.04 and 26.04, found $PRETTY_NAME" >&2

install -d -m 755 "$ETC"
installed_role=$(cat "$ETC/role" 2>/dev/null || true)
[[ -n "$installed_role" || ! -d "$PREFIX/releases" ]] || installed_role=all
role=${role:-${installed_role:-all}}
[[ "$role" =~ ^(all|control|media|tern)$ ]] || die '--role must be control, media or tern'
[[ ! -d "$PREFIX/releases" || "$role" == "$installed_role" ]] || die "this host already has the $installed_role role; use another host for $role"
has() { [[ "$role" == all || "$role" == "$1" ]]; }
if [[ ! -f "$ETC/flock.env" ]]; then
  echo "$role" >"$ETC/role"
  if [[ "$role" == all ]]; then
    install -m 640 "$here/flock.env.example" "$ETC/flock.env"
    die "wrote $ETC/flock.env; set PUBLIC_IP (and FLOCK_DOMAIN for HTTPS), then run this again"
  fi
  install -m 640 "$here/$role.env.example" "$ETC/flock.env"
  die "wrote $ETC/flock.env for the $role role; fill in the required values, then run this again"
fi
set -a
# shellcheck source=/dev/null
source "$ETC/flock.env"
set +a
is_private() {
  PYTHONPATH="$(dirname "$here")/apps/flock_control/flock_control" python3 -B -c 'import sys, gunicorn_conf; sys.exit(not gunicorn_conf.is_private(sys.argv[1]))' "$1"
}
is_node_url() {
  PYTHONPATH="$(dirname "$here")/apps/flock_control/flock_control" python3 -B - "$1" "$2" <<'PY'
import sys
from urllib.parse import urlsplit
from gunicorn_conf import is_private
url, path = sys.argv[1:]
try:
    parts = urlsplit(url)
    host, port = parts.hostname, parts.port
except ValueError:
    sys.exit(1)
private = parts.scheme == 'http' and port and host and is_private(host)
clean = not any(character in '@?#' or character.isspace() for character in url)
sys.exit(not (clean and host and port != 0 and parts.path == path and (private or parts.scheme == 'https')))
PY
}
release_has_datum_agent() {
  [[ -f "$1/deploy/systemd/flock-datum-agent.timer" ]] || return 1
  [[ "$role" != tern ]] || grep -q FLOCK_DATUM_AGENT "$1/deploy/tern.env.example"
}
require() { [[ -n "${!1:-}" ]] || die "set $1 in $ETC/flock.env"; }
require_private_ip() {
  require PRIVATE_IP
  [[ "$PRIVATE_IP" != 127.* && "$PRIVATE_IP" != ::1 ]] && is_private "$PRIVATE_IP" ||
    die 'PRIVATE_IP must be an address in a private range that other hosts can reach, without brackets'
}
[[ "$role" == control ]] || require PUBLIC_IP
if [[ "$role" != all ]] && ! command -v python3 >/dev/null; then
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends python3 >/dev/null || die 'could not install python3'
fi
certificate_domains=()
case "$role" in
  all)
    [[ -z "${FLOCK_DOMAIN:-}" ]] || certificate_domains=("$FLOCK_DOMAIN" ${FLOCK_TURN_DOMAIN:+"$FLOCK_TURN_DOMAIN"})
    ;;
  control)
    require_private_ip
    [[ "${FLOCK_MEDIA_NODES:-}" == 1 ]] || die 'the control role needs FLOCK_MEDIA_NODES=1'
    [[ -z "${FLOCK_DOMAIN:-}" ]] || certificate_domains=("$FLOCK_DOMAIN")
    ;;
  media)
    [[ "${FLOCK_NODE_ID:-}" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || die "set FLOCK_NODE_ID in $ETC/flock.env to the name used with 'flockctl node secret'"
    is_node_url "${CONTROL_URL:-}" '' ||
      die 'CONTROL_URL must be https, or http with a private address and a port, for example http://[fd00::1]:8020, and end there'
    [[ -n "${FLOCK_DOMAIN:-}${FLOCK_SIGNALING_URL:-}" ]] || die "set FLOCK_DOMAIN in $ETC/flock.env"
    [[ "${FLOCK_SIGNALING_URL:-wss://default/signal}" =~ ^wss://[^/@?#[:space:]]+/signal$ ]] || die 'FLOCK_SIGNALING_URL must look like wss://media-1.example.com/signal'
    [[ -n "${FLOCK_TURN_DOMAIN:-}${TURN_URLS:-}" ]] || die "set FLOCK_TURN_DOMAIN in $ETC/flock.env"
    is_node_url "${TURN_HEALTH_URL:-}" /turn-health ||
      die 'TURN_HEALTH_URL must be https, or http with a private address and a port, for example http://[fd00::2]:3480/turn-health'
    grep -Eqxs 'flnd_[a-f0-9]{64}' "$ETC/node-secret" || die "put the secret from 'flockctl node secret <name>' on the Control host in $ETC/node-secret"
    grep -qs '[^[:space:]]' "$ETC/turn-secret" || die "copy the Tern Node's $ETC/turn-secret to $ETC/turn-secret"
    [[ -z "${FLOCK_DOMAIN:-}" ]] || certificate_domains=("$FLOCK_DOMAIN")
    FLOCK_RECORDING=0
    ;;
  tern)
    require_private_ip
    require TURN_ALLOWED_PEER_IPS
    [[ -z "${FLOCK_TURN_DOMAIN:-}" ]] || certificate_domains=("$FLOCK_TURN_DOMAIN")
    FLOCK_RECORDING=0 STT_URL=""
    ;;
esac
((${#certificate_domains[@]} == 0)) || [[ -n "${LETSENCRYPT_EMAIL:-}" ]] || die 'a domain needs LETSENCRYPT_EMAIL'
echo "$role" >"$ETC/role"

if [[ -n ${FLOCK_QDISC_MAX_BURST:-} && ! $FLOCK_QDISC_MAX_BURST =~ ^[1-9][0-9]{0,8}$ ]]; then
  die 'FLOCK_QDISC_MAX_BURST must be a positive packet count of up to nine digits'
fi

if [[ ! ${FLOCK_PROJECT_SPEECH_MINUTES:-0} =~ ^[0-9]{1,9}$ ]]; then
  die 'FLOCK_PROJECT_SPEECH_MINUTES must be a whole number of minutes'
fi

STT_API_KEY_FILE=${STT_API_KEY_FILE:-$ETC/stt-key} FLOCK_CAPTION_WORKERS=${FLOCK_CAPTION_WORKERS:-2}
if [[ -n "${STT_URL:-}" ]]; then
  [[ "$STT_URL" =~ ^(https://|http://(127\.0\.0\.1|localhost)([:/]|$)) ]] || die 'STT_URL must use https outside this host'
  grep -qs '[^[:space:]]' "$STT_API_KEY_FILE" || die "STT_URL needs the speech gateway key in $STT_API_KEY_FILE"
  [[ "$FLOCK_CAPTION_WORKERS" =~ ^([1-9]|1[0-6])$ ]] || die 'FLOCK_CAPTION_WORKERS must be 1 to 16'
fi

[[ ${FLOCK_RECORDING:-0} =~ ^[01]$ ]] || die 'FLOCK_RECORDING must be 0 or 1'
if [[ -z "${FLOCK_RECORDING:-}" ]] && systemctl is-enabled --quiet flock-recording.service 2>/dev/null; then
  die "this host already runs a recording worker; set FLOCK_RECORDING=1 in $ETC/flock.env to keep it, or 0 to remove it"
fi

FLOCK_CENTRAL_TOKEN_FILE=${FLOCK_CENTRAL_TOKEN_FILE:-$ETC/central-token}
if has control && [[ -n "${FLOCK_DATUM_URL:-}" ]]; then
  for url in "$FLOCK_DATUM_URL" "${FLOCK_CENTRAL_URL:-}"; do
    [[ "$url" =~ ^(https://|http://(127\.0\.0\.1|localhost|\[::1\])([:/]|$)) ]] || die 'FLOCK_DATUM_URL needs FLOCK_CENTRAL_URL, and both must use https outside this host'
  done
  require FLOCK_DATUM_REGION
  grep -qs '[^[:space:]]' "$FLOCK_CENTRAL_TOKEN_FILE" || die "FLOCK_DATUM_URL needs the token for Central in $FLOCK_CENTRAL_TOKEN_FILE"
fi
[[ ${FLOCK_DATUM_AGENT:-0} =~ ^[01]$ ]] || die 'FLOCK_DATUM_AGENT must be 0 or 1'
if [[ "${FLOCK_DATUM_AGENT:-0}" == 1 ]]; then
  if [[ "$role" == tern ]]; then
    is_node_url "${CONTROL_URL:-}" '' ||
      die 'FLOCK_DATUM_AGENT needs CONTROL_URL, which must be https, or http with a private address and a port, for example http://[fd00::1]:8020, and end there'
    grep -Eqxs 'fltn_[a-f0-9]{64}' "$ETC/tern-secret" || die "put the secret from 'flockctl tern secret <name>' on the Control host in $ETC/tern-secret"
    [[ ! -e "$PREFIX/current" ]] || release_has_datum_agent "$PREFIX/current" ||
      die 'upgrade this Tern Node without FLOCK_DATUM_AGENT first, then set it and run the installer again; the running release could not be restored with it'
  fi
  ! has control || require FLOCK_DATUM_URL
fi

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

render() {
  sed -e "s|@PREFIX@|$PREFIX|g" -e "s|@STATE@|$STATE|g" -e "s|@ETC@|$ETC|g" "$1"
}
url_host() { if [[ "$1" == *:* ]]; then echo "[$1]"; else echo "$1"; fi; }
unit_in_role() {
  case "$1" in
    flock.target) ;;
    flock-gateway.service) [[ "$role" != tern ]] ;;
    flock-captions@.service) has media ;;
    flock-turn.service) has tern ;;
    flock-turn-health.service) [[ "$role" == tern ]] ;;
    flock-datum-agent.*) ;;
    *) has control ;;
  esac
}
override() {
  install -d -m 755 "/etc/systemd/system/$1.service.d"
  cat >"/etc/systemd/system/$1.service.d/role.conf"
}
install_units() {
  sed -e "s|^PREFIX=.*|PREFIX=\${FLOCK_PREFIX:-$PREFIX}|" -e "s|^STATE=.*|STATE=\${FLOCK_STATE:-$STATE}|" \
    -e "s|^ETC=.*|ETC=\${FLOCK_ETC:-$ETC}|" "$here/flockctl" >"$stage/flockctl"
  install -m 755 "$stage/flockctl" /usr/local/sbin/flockctl
  for unit in "$here"/systemd/*; do
    unit_in_role "$(basename "$unit")" || continue
    render "$unit" >"/etc/systemd/system/$(basename "$unit")"
  done
  if [[ "$role" == control ]]; then
    override flock-control <<EOF
[Unit]
Wants=network-online.target
After=network-online.target
[Service]
Environment="FLOCK_PRIVATE_BIND=--bind $(url_host "$PRIVATE_IP"):8020"
EOF
  elif [[ "$role" == tern ]]; then
    override flock-turn <<EOF
[Service]
AmbientCapabilities=CAP_NET_BIND_SERVICE
EOF
  elif [[ "$role" == media ]]; then
    override flock-gateway <<EOF
[Service]
SupplementaryGroups=flock-services flock-recording flock-turn flock-media
EOF
    override flock-captions@ <<EOF
[Service]
SupplementaryGroups=flock-services flock-media
EOF
  fi
  systemctl daemon-reload
}
stop_unsupported() {
  local kind
  for kind in captions transcription; do
    [[ -f "$1/deploy/systemd/flock-$kind@.service" ]] || systemctl stop "flock-$kind@*.service"
  done
  ! has control || [[ -f "$1/deploy/systemd/flock-recording.service" ]] || systemctl stop flock-recording.service
  ! has control || [[ -f "$1/deploy/systemd/flock-telemetry.timer" ]] || systemctl disable --quiet --now flock-telemetry.timer
  release_has_datum_agent "$1" || stop_datum_agent
}
stop_datum_agent() {
  /usr/local/sbin/flockctl datum-agent remove ||
    echo 'Warning: the Datum agent did not stop; check systemctl status flock-datum-agent.timer vector' >&2
}
switch_to() {
  local target=$1 current
  current=$(readlink "$PREFIX/current" 2>/dev/null || true)
  [[ "$current" != "$target" ]] || return 0
  [[ -z "$current" ]] || ln -sfn "$current" "$PREFIX/previous"
  ln -sfn "$target" "$PREFIX/current.new" && mv -T "$PREFIX/current.new" "$PREFIX/current"
}
configure_telemetry() {
  local action=disable
  [[ -z "${FLOCK_DATUM_URL:-}" ]] || action=enable
  ! has control || systemctl "$action" --quiet --now flock-telemetry.timer
  [[ "${FLOCK_DATUM_AGENT:-0}" == 1 ]] || { stop_datum_agent; return; }
  { systemctl enable --quiet --now flock-datum-agent.timer && systemctl start flock-datum-agent.service; } ||
    echo 'Warning: the Datum agent did not start; if its timer is active, Flock tries again every hour. See journalctl -u flock-datum-agent' >&2
}
share_secret() {
  chown "root:${2:-flock}" "$1"
  chmod 640 "$1"
}
prepare_speech() {
  [[ -n "${STT_URL:-}" ]] || return 0
  has control || return 0
  python3 "$release/scripts/install-caption-decoder.py" || { sleep 5; python3 "$release/scripts/install-caption-decoder.py"; }
  runuser -u flock-speech -- "$release/.dev/captions/bin/ffmpeg" -version >/dev/null || die 'the flock-speech user cannot run ffmpeg'
}
prepare_telemetry() {
  if [[ "$role" == tern && "${FLOCK_DATUM_AGENT:-0}" == 1 ]]; then
    chown root:root "$ETC/tern-secret"
    chmod 600 "$ETC/tern-secret"
  fi
  has control && [[ -n "${FLOCK_DATUM_URL:-}" ]] || return 0
  share_secret "$FLOCK_CENTRAL_TOKEN_FILE"
  as_flock test -r "$FLOCK_CENTRAL_TOKEN_FILE" || die "the flock user cannot read $FLOCK_CENTRAL_TOKEN_FILE"
}
prepare_recording() {
  [[ "${FLOCK_RECORDING:-0}" == 1 && ! -f "$release/.recording-ready" ]] || return 0
  (
    cd "$release"
    timeout 900 env PLAYWRIGHT_BROWSERS_PATH="$VENDOR/playwright" PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 \
      "$VENDOR/node/bin/node" node_modules/@playwright/test/cli.js install --with-deps --only-shell chromium >"$stage/playwright.log" 2>&1 ||
      { tail -n 40 "$stage/playwright.log" >&2; echo 'flock install: could not install the recording browser' >&2; exit 1; }
    env PATH="$VENDOR/node/bin:$PATH" node_modules/.bin/esbuild workers/recording/renderer.ts --bundle --format=iife --log-level=warning \
      --outfile=.dev/recording-renderer/renderer.js
  )
  chmod -R go-w,a+rX "$VENDOR/playwright" "$release/.dev"
  touch "$release/.recording-ready"
}
worker_units() {
  if [[ -n "${STT_URL:-}" ]]; then
    ! has media || seq -f 'flock-captions@%g.service' "$FLOCK_CAPTION_WORKERS"
    ! has control || seq -f 'flock-transcription@%g.service' 2
  fi
  [[ "${FLOCK_RECORDING:-0}" != 1 ]] || echo flock-recording.service
}
ensure_users() {
  for svc_group in flock-services flock-fleet flock-tls flock-media; do
    getent group "$svc_group" >/dev/null 2>&1 || groupadd --system "$svc_group"
  done
  for svc_user in flock flock-gateway flock-recording flock-speech flock-turn flock-turn-health; do
    id "$svc_user" >/dev/null 2>&1 || useradd --system --home-dir "$STATE" --shell /usr/sbin/nologin "$svc_user"
    usermod -aG flock-services "$svc_user"
  done
}

migrate_flock_secret() {
  local rel=$1 dest=$2 grp=$3 rc=0
  (
    umask 077
    timeout 10 runuser -u flock -- python3 -I -c '
import errno,os,stat,sys
try:
 c=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
except FileNotFoundError: sys.exit(3)
try:
 ps=[p for p in sys.argv[2].split("/") if p]
 for p in ps[:-1]: n=os.open(p,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=c); os.close(c); c=n
 f=os.open(ps[-1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=c)
 try:
  st=os.fstat(f); assert stat.S_ISREG(st.st_mode) and 0<st.st_size<=4096
  d=os.read(f,4097); assert 0<len(d)<=4096; sys.stdout.buffer.write(d)
 finally: os.close(f)
except OSError as e:
 sys.exit(3 if e.errno==errno.ENOENT else 2)
finally: os.close(c)
' "$STATE/data" "$rel" >"$dest.tmp"
  ) || rc=$?
  if (( rc == 0 )) && [[ -s "$dest.tmp" ]]; then
    if [[ -f "$dest" ]] && cmp -s "$dest.tmp" "$dest"; then
      rm -f "$dest.tmp"
      chown "root:$grp" "$dest" && chmod 640 "$dest" || die "failed setting permissions on $dest"
      return 0
    fi
    chown "root:$grp" "$dest.tmp" && chmod 640 "$dest.tmp" && mv -f "$dest.tmp" "$dest" || die "failed installing secret $dest"
    return 0
  fi
  rm -f "$dest.tmp"
  (( rc == 3 )) && return 3
  die "failed migrating secret $rel"
}

configure_workers() {
  local keys=$ETC/worker-keys pool pools=() grp
  systemctl stop 'flock-captions@*.service' 'flock-transcription@*.service'
  if has control; then
    systemctl stop flock-recording.service
    systemctl disable --quiet flock-recording.service
  fi
  rm -f /etc/systemd/system/flock.target.wants/flock-{captions,transcription}@*.service
  systemctl daemon-reload
  [[ -n "$(worker_units)" ]] || return 0
  [[ -z "${STT_URL:-}" || "$role" != all ]] || pools+=(captions)
  [[ -z "${STT_URL:-}" ]] || ! has control || pools+=(transcription)
  [[ "${FLOCK_RECORDING:-0}" != 1 ]] || pools+=(recording)
  install -d -o root -g root -m 755 "$keys"
  for pool in ${pools[@]+"${pools[@]}"}; do
    grp=flock-speech
    [[ "$pool" != recording ]] || grp=flock-recording
    if [[ ! -s "$keys/$pool" ]]; then
      local mrc=0
      migrate_flock_secret "processing-workers/$pool" "$keys/$pool" "$grp" || mrc=$?
      if (( mrc == 0 )); then
        runuser -u flock -- rm -f "$STATE/data/processing-workers/$pool" || true
      elif (( mrc == 3 )); then
        (umask 077; openssl rand -hex 32 >"$keys/$pool.tmp")
        chown "root:$grp" "$keys/$pool.tmp"
        chmod 640 "$keys/$pool.tmp"
        mv -f "$keys/$pool.tmp" "$keys/$pool"
      else
        die "failed migrating secret processing-workers/$pool"
      fi
    else
      chown "root:$grp" "$keys/$pool"
      chmod 640 "$keys/$pool"
      runuser -u flock -- rm -f "$STATE/data/processing-workers/$pool" || true
    fi
  done
  worker_units | xargs systemctl enable --quiet
}
sync_service_secrets() {
  [[ "$role" == tern ]] || systemctl stop flock-gateway.service 2>/dev/null || true
  chown root:flock-services "$STATE"
  chmod 750 "$STATE"
  [[ ! -d "$ETC/tls" ]] || chown -hR root:flock-tls "$ETC/tls"
  [[ ! -f "$ETC/renew-hook" ]] || sed -i 's/-g flock /-g flock-tls /g; s/-u flock /-u flock-turn /g' "$ETC/renew-hook"
  if [[ -n "${STT_URL:-}" && -f "${STT_API_KEY_FILE:-}" ]]; then
    share_secret "$STT_API_KEY_FILE" flock-speech
    runuser -u flock-speech -- test -r "$STT_API_KEY_FILE" || die "the flock-speech user cannot read $STT_API_KEY_FILE"
  fi
  if [[ "$role" == media ]]; then
    share_secret "$ETC/node-secret" flock-media
    share_secret "$ETC/turn-secret" flock-turn
  fi
  if has tern; then
    if [[ ! -s "$ETC/turn-secret" ]]; then
      local trc=0
      migrate_flock_secret "turn-secret" "$ETC/turn-secret" flock-turn || trc=$?
      if (( trc == 3 )); then
        (umask 077; openssl rand -hex 32 >"$ETC/turn-secret.tmp")
        chown root:flock-turn "$ETC/turn-secret.tmp"
        chmod 640 "$ETC/turn-secret.tmp"
        mv -f "$ETC/turn-secret.tmp" "$ETC/turn-secret"
      elif (( trc != 0 )); then
        die "failed migrating secret turn-secret"
      fi
    else
      chown root:flock-turn "$ETC/turn-secret"
      chmod 640 "$ETC/turn-secret"
    fi
    runuser -u flock -- rm -f "$STATE/data/turn-secret" || true
    chown -hR flock-turn:flock-turn "$STATE/turn"
    chmod 750 "$STATE/turn"
  fi
  if [[ "$role" != tern ]]; then
    python3 -I - "$STATE" <<'PY'
import os, re, stat, subprocess, sys
state = sys.argv[1]
listing = subprocess.run(
    ['runuser', '-u', 'flock', '--', 'python3', '-I', '-c',
     'import os,re,stat,sys\n'
     'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
     'd=os.open("data",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
     'for fn in sorted(os.listdir(d)):\n'
     ' if re.fullmatch(r"metering-[0-9]+\\.sqlite(?:-(?:wal|shm))?",fn) and stat.S_ISREG(os.lstat(fn,dir_fd=d).st_mode): print(fn)\n',
     state],
    capture_output=True, text=True, check=False,
)
for fn in (listing.stdout or '').splitlines():
    reader = subprocess.Popen(
        ['runuser', '-u', 'flock', '--', 'python3', '-I', '-c',
         'import os,stat,sys\n'
         'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
         'd=os.open("data",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
         'f=os.open(sys.argv[2],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=d)\n'
         'assert stat.S_ISREG(os.fstat(f).st_mode)\n'
         'while b:=os.read(f,65536): sys.stdout.buffer.write(b)\n',
         state, fn],
        stdout=subprocess.PIPE,
    )
    writer = subprocess.Popen(
        ['runuser', '-u', 'flock-gateway', '--', 'python3', '-I', '-c',
         'import os,sys\n'
         'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
         'g=os.open("gateway",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
         'tmp=f".{sys.argv[2]}.mig.{os.getpid()}"\n'
         'fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=g)\n'
         'with os.fdopen(fd,"wb") as out:\n'
         ' while b:=sys.stdin.buffer.read(65536): out.write(b)\n'
         ' out.flush(); os.fsync(out.fileno())\n'
         'os.replace(tmp,sys.argv[2],src_dir_fd=g,dst_dir_fd=g)\n',
         state, fn],
        stdin=reader.stdout,
    )
    assert reader.stdout is not None
    reader.stdout.close()
    if writer.wait() != 0 or reader.wait() != 0:
        sys.exit(f'flock install: failed migrating metering spool {fn}')
    subprocess.run(
        ['runuser', '-u', 'flock', '--', 'python3', '-I', '-c',
         'import os,sys\n'
         'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
         'd=os.open("data",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
         'os.unlink(sys.argv[2],dir_fd=d)\n',
         state, fn],
        check=True,
    )
PY
  fi
  if has control; then
    local frc=0
    migrate_flock_secret "fleet-secret" "$ETC/fleet-secret" flock-fleet || frc=$?
    (( frc == 0 || frc == 3 )) || exit 1
    if runuser -u flock -- test -d "$STATE/data/recordings" && ! runuser -u flock -- test -L "$STATE/data/recordings"; then
      python3 -I - "$STATE" <<'PY'
import os, re, stat, subprocess, sys
state = sys.argv[1]
listing = subprocess.run(
    ['runuser', '-u', 'flock', '--', 'python3', '-I', '-c',
     'import os,re,stat,sys\n'
     'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
     'd=os.open("data",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
     'rec=os.open("recordings",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=d)\n'
     'for cap in sorted(os.listdir(rec)):\n'
     ' if not re.fullmatch(r"[0-9a-f]{16,64}",cap): continue\n'
     ' if not stat.S_ISDIR(os.lstat(cap,dir_fd=rec).st_mode): continue\n'
     ' cfd=os.open(cap,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=rec)\n'
     ' for fn in sorted(os.listdir(cfd)):\n'
     '  if not re.fullmatch(r"[A-Za-z0-9._-]{1,128}",fn): continue\n'
     '  if stat.S_ISREG(os.lstat(fn,dir_fd=cfd).st_mode): print(cap+"/"+fn)\n'
     ' os.close(cfd)\n',
     state],
    capture_output=True, text=True, check=True,
)
caps = set()
for rel in (listing.stdout or '').splitlines():
    cap, fn = rel.split('/', 1)
    caps.add(cap)
    reader = subprocess.Popen(
        ['runuser', '-u', 'flock', '--', 'python3', '-I', '-c',
         'import os,stat,sys\n'
         'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
         'd=os.open("data",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
         'rec=os.open("recordings",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=d)\n'
         'c=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=rec)\n'
         'f=os.open(sys.argv[3],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=c)\n'
         'st=os.fstat(f)\n'
         'assert stat.S_ISREG(st.st_mode)\n'
         'print(st.st_size,file=sys.stderr,flush=True)\n'
         'while b:=os.read(f,65536): sys.stdout.buffer.write(b)\n',
         state, cap, fn],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    tmp_name = f'.{fn}.migrate.{os.getpid()}'
    writer = subprocess.Popen(
        ['runuser', '-u', 'flock-recording', '--', 'python3', '-I', '-c',
         'import os,sys\n'
         'os.umask(0o007)\n'
         'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
         'rec=os.open("recordings",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
         'try: os.mkdir(sys.argv[2],0o2770,dir_fd=rec)\n'
         'except FileExistsError: pass\n'
         'c=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=rec)\n'
         'os.fchmod(c,0o2770)\n'
         'fd=os.open(sys.argv[3],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o660,dir_fd=c)\n'
         'written=0\n'
         'try:\n'
         ' with os.fdopen(fd,"wb") as out:\n'
         '  while b:=sys.stdin.buffer.read(65536):\n'
         '   out.write(b)\n'
         '   written+=len(b)\n'
         '  out.flush()\n'
         '  os.fchmod(out.fileno(),0o660)\n'
         '  os.fsync(out.fileno())\n'
         ' print(written,file=sys.stderr,flush=True)\n'
         'except BaseException:\n'
         ' try: os.unlink(sys.argv[3],dir_fd=c)\n'
         ' except OSError: pass\n'
         ' raise\n',
         state, cap, tmp_name],
        stdin=reader.stdout, stderr=subprocess.PIPE,
    )
    assert reader.stdout is not None
    reader.stdout.close()
    _, w_err = writer.communicate()
    _, r_err = reader.communicate()
    if reader.returncode != 0 or writer.returncode != 0 or r_err.strip() != w_err.strip():
        subprocess.run(
            ['runuser', '-u', 'flock-recording', '--', 'python3', '-I', '-c',
             'import os,sys\n'
             'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
             'rec=os.open("recordings",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
             'c=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=rec)\n'
             'try: os.unlink(sys.argv[3],dir_fd=c)\n'
             'except OSError: pass\n',
             state, cap, tmp_name],
            check=False,
        )
        sys.exit(f'flock install: failed migrating recording {cap}/{fn}')
    subprocess.run(
        ['runuser', '-u', 'flock-recording', '--', 'python3', '-I', '-c',
         'import os,sys\n'
         'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
         'rec=os.open("recordings",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
         'c=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=rec)\n'
         'os.replace(sys.argv[3],sys.argv[4],src_dir_fd=c,dst_dir_fd=c)\n',
         state, cap, tmp_name, fn],
        check=True,
    )
    subprocess.run(
        ['runuser', '-u', 'flock', '--', 'python3', '-I', '-c',
         'import os,sys\n'
         'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
         'd=os.open("data",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
         'rec=os.open("recordings",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=d)\n'
         'c=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=rec)\n'
         'os.unlink(sys.argv[3],dir_fd=c)\n',
         state, cap, fn],
        check=True,
    )
for cap in sorted(caps):
    subprocess.run(
        ['runuser', '-u', 'flock', '--', 'python3', '-I', '-c',
         'import os,sys\n'
         'r=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\n'
         'd=os.open("data",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=r)\n'
         'rec=os.open("recordings",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=d)\n'
         'try: os.rmdir(sys.argv[2],dir_fd=rec)\n'
         'except OSError: pass\n',
         state, cap],
        check=False,
    )
PY
    fi
  fi
}
current_log() { journalctl -u "$1" "_SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value "$1")"; }
check_registration() {
  local deadline=$((SECONDS + 30))
  until [[ "$(current_log flock-gateway.service)" == *'"event":"media_node_status"'* ]]; do
    (( SECONDS < deadline )) || die 'Control did not accept this Media Node; see journalctl -u flock-gateway'
    sleep 1
  done
}
check_workers() {
  local unit deadline=$((SECONDS + 30))
  for unit in $(worker_units); do
    until systemctl is-active --quiet "$unit" && [[ "$(current_log "$unit")" == *' worker ready'* ]]; do
      (( SECONDS < deadline )) || die "$unit did not become ready; see journalctl -u $unit"
      sleep 1
    done
  done
}
restart_changed_database() {
  if cmp -s "$ETC/mariadb.cnf" "$ETC/.mariadb.cnf.applied" && cmp -s /etc/systemd/system/flock-mariadb.service "$ETC/.mariadb.service.applied"; then
    return 0
  fi
  log 'Restarting MariaDB with its new settings'
  systemctl restart flock-mariadb.service
  install -m 644 "$ETC/mariadb.cnf" "$ETC/.mariadb.cnf.applied"
  install -m 644 /etc/systemd/system/flock-mariadb.service "$ETC/.mariadb.service.applied"
  wait_for_database
}
restart_app() {
  configure_workers
  sync_service_secrets
  case "$role" in
    all)
      systemctl restart flock-redis.service flock-control.service
      systemctl restart flock-turn.service flock-gateway.service
      ;;
    control)
      systemctl restart flock-redis.service flock-control.service
      systemctl restart flock-gateway.service
      ;;
    media) systemctl restart flock-gateway.service ;;
    tern) systemctl restart flock-turn.service flock-turn-health.service ;;
  esac
  worker_units | xargs --no-run-if-empty systemctl start
  systemctl start flock.target
  /usr/local/sbin/flockctl wait
  [[ "$role" != media ]] || check_registration
  check_workers
}
drain_gateway() {
  has media || return 0
  systemctl is-active --quiet flock-gateway.service || return 0
  local url="http://127.0.0.1:${SERVER_PORT:-7880}/metrics" deadline=$((SECONDS + drain_timeout)) metrics rooms peers
  log "Draining gateway (timeout ${drain_timeout}s)"
  while true; do
    systemctl is-active --quiet flock-gateway.service || return 0
    rooms="" peers=""
    if metrics=$(curl -fsS --max-time 5 "$url" 2>/dev/null); then
      rooms=$(awk '$1 == "flock_rooms_active" { print $2; exit }' <<<"$metrics")
      peers=$(awk '$1 == "flock_peers_active" { print $2; exit }' <<<"$metrics")
      if [[ "$rooms" == 0 && "$peers" == 0 ]]; then
        return 0
      fi
    fi
    if (( SECONDS >= deadline )); then
      die "drain timed out after ${drain_timeout}s with ${rooms:-unknown} active rooms and ${peers:-unknown} active peers"
    fi
    sleep 2
  done
}

if [[ -n "$activate" ]]; then
  release=$(cd "$activate" && pwd -P)
  [[ "$release" == "$PREFIX/releases/"* && -f "$release/.complete" ]] || die "$activate is not a complete Flock release"
  ensure_users
  prepare_speech
  prepare_telemetry
  prepare_recording
  install_units
  if (( drain == 1 )); then
    drain_gateway
  fi
  switch_to "$release"
  restart_app
  configure_telemetry
  echo "Flock is running $(basename "$release")"
  exit 0
fi

log 'Installing system packages'
packages=(build-essential pkg-config python3 git curl ca-certificates xz-utils openssl perl)
! has control || packages+=(libaio1t64 liburing2 libnuma1 libncurses6)
((${#certificate_domains[@]} == 0)) || packages+=(certbot)
((${#certificate_domains[@]} == 0)) || [[ "$role" == tern ]] || packages+=(nginx libnginx-mod-stream)
[[ "${FLOCK_RECORDING:-0}" != 1 ]] || packages+=(ffmpeg)
DEBIAN_FRONTEND=noninteractive timeout 900 apt-get update -qq || die 'could not refresh the package lists within 15 minutes; run this again'
DEBIAN_FRONTEND=noninteractive timeout 900 apt-get install -y -qq --no-install-recommends --download-only "${packages[@]}" >/dev/null ||
  die 'could not download the system packages within 15 minutes; run this again'
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${packages[@]}" >/dev/null
! has control || [[ -e /usr/lib/x86_64-linux-gnu/libaio.so.1 ]] || ln -s libaio.so.1t64 /usr/lib/x86_64-linux-gnu/libaio.so.1

ensure_users
install -d -m 755 "$PREFIX" "$VENDOR" "$PREFIX/releases"
[[ -d "$STATE" ]] || install -d -o root -g flock-services -m 750 "$STATE"
[[ -d "$ETC/tls" ]] || install -d -o root -g flock-tls -m 750 "$ETC/tls"
install -d -o flock -g flock -m 700 "$STATE/data" "$STATE/run"
install -d -o flock-gateway -g flock-gateway -m 700 "$STATE/gateway"
[[ -d "$STATE/turn" ]] || install -d -o flock-turn -g flock-turn -m 750 "$STATE/turn"
if has control; then
  install -d -o root -g flock -m 750 "$STATE/control"
  install -d -o flock -g flock -m 700 "$STATE/mariadb" "$STATE/mariadb-binlog" "$STATE/credentials" "$STATE/control/sites" "$STATE/control/logs"
  install -d -o flock-recording -g flock-recording -m 2770 "$STATE/recordings"
  install -d -o root -g root -m 700 "${FLOCK_BACKUP_DIR:-$STATE/backups}" "${FLOCK_BACKUP_DIR:-$STATE/backups}/binlogs"
  backup_key=${FLOCK_BACKUP_KEY_FILE:-$ETC/backup-key}
  if [[ ! -f "$backup_key" ]]; then
    install -d -m 755 "$(dirname "$backup_key")"
    (umask 077; openssl rand -hex 32 >"$backup_key")
  fi
fi
prepare_telemetry

fetch() {
  local url=$1 digest=$2 out=$3
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 30 --speed-limit 1024 --speed-time 60 --max-time 900 --retry-max-time 900 "$url" --output "$out"
  printf '%s  %s\n' "$digest" "$out" | sha256sum --check --strict --quiet
}
unpack() { tar --no-same-owner --no-same-permissions "$@"; }
place() { chown -R root:root "$1" && chmod -R go-w,a+rX "$1" && mv -T "$1" "$2"; }

log 'Installing pinned runtimes'
node_home=$VENDOR/node-$NODE_VERSION
if [[ ! -x "$node_home/bin/node" ]]; then
  fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" "$NODE_SHA256" "$stage/node.tar.xz"
  mkdir "$stage/node" && unpack -xJf "$stage/node.tar.xz" -C "$stage/node" --strip-components 1
  PATH="$stage/node/bin:$PATH" npm install --global --silent --prefix "$stage/node" "yarn@$YARN_VERSION"
  place "$stage/node" "$node_home"
fi
uv_home=$VENDOR/uv-$UV_VERSION
if [[ ! -x "$uv_home/uv" ]]; then
  fetch "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-x86_64-unknown-linux-gnu.tar.gz" "$UV_SHA256" "$stage/uv.tar.gz"
  mkdir "$stage/uv" && unpack -xzf "$stage/uv.tar.gz" -C "$stage/uv" --strip-components 1
  place "$stage/uv" "$uv_home"
fi
mariadb_home=$VENDOR/mariadb-$MARIADB_VERSION
if has control && [[ ! -x "$mariadb_home/bin/mariadbd" ]]; then
  name=mariadb-$MARIADB_VERSION-linux-systemd-x86_64
  fetch "https://archive.mariadb.org/mariadb-$MARIADB_VERSION/bintar-linux-systemd-x86_64/$name.tar.gz" "$MARIADB_SHA256" "$stage/mariadb.tar.gz"
  unpack -xzf "$stage/mariadb.tar.gz" -C "$stage" --exclude='*/mariadb-test' --exclude='*/sql-bench'
  place "$stage/$name" "$mariadb_home"
fi
redis_home=$VENDOR/redis-$REDIS_VERSION
if has control && [[ ! -x "$redis_home/bin/redis-server" ]]; then
  fetch "https://download.redis.io/releases/redis-$REDIS_VERSION.tar.gz" "$REDIS_SHA256" "$stage/redis.tar.gz"
  unpack -xzf "$stage/redis.tar.gz" -C "$stage"
  make -s -C "$stage/redis-$REDIS_VERSION/src" -j"$(nproc)" MALLOC=libc BUILD_TLS=no USE_SYSTEMD=no redis-server redis-cli >/dev/null
  install -d "$stage/redis-bin/bin"
  install "$stage/redis-$REDIS_VERSION/src/redis-server" "$stage/redis-$REDIS_VERSION/src/redis-cli" "$stage/redis-bin/bin/"
  place "$stage/redis-bin" "$redis_home"
fi
links=("node:$node_home" "uv:$uv_home")
! has control || links+=("mariadb:$mariadb_home" "redis:$redis_home")
for link in "${links[@]}"; do
  ln -sfn "${link#*:}" "$VENDOR/${link%%:*}"
done
export PATH="$node_home/bin:$uv_home:$mariadb_home/bin:$redis_home/bin:$PATH"
export UV_PYTHON_INSTALL_DIR=$VENDOR/python UV_PYTHON_PREFERENCE=only-managed UV_CACHE_DIR=$stage/uv-cache
if ! has control; then
  uv python install --quiet --no-bin "$PYTHON_VERSION"
  chmod -R go-w,a+rX "$UV_PYTHON_INSTALL_DIR"
  ln -sfn "$(uv python find --no-project "$PYTHON_VERSION")" "$VENDOR/python3"
fi

log 'Building the release'
installed=$(cd "$source_dir" && pwd -P)
if [[ -z "$ref" && "$installed" == "$PREFIX/releases/"* && -f "$installed/.complete" ]]; then
  release=$installed version=$(basename "$release") commit=""
elif [[ -n "$ref" ]]; then
  git init --quiet "$stage/src"
  git -C "$stage/src" fetch --quiet --depth 1 "$REPO" "$ref"
  git -C "$stage/src" checkout --quiet --detach FETCH_HEAD
  version=$ref
elif git -c safe.directory="$source_dir" -C "$source_dir" rev-parse --git-dir >/dev/null 2>&1; then
  source_git() { git -c safe.directory="$source_dir" -C "$source_dir" "$@"; }
  git -c safe.directory="$source_dir" -c safe.directory="$source_dir/.git" clone --quiet --no-local "$source_dir" "$stage/src"
  git -C "$stage/src" checkout --quiet --detach "$(source_git rev-parse HEAD)"
  version=$(source_git describe --tags --always 2>/dev/null || true)
else
  [[ -f "$source_dir/deploy/install.sh" && -d "$source_dir/apps/flock_control" && -f "$source_dir/yarn.lock" ]] ||
    die "$source_dir is not a Flock checkout or source tree"
  mkdir "$stage/src"
  tar -C "$source_dir" --exclude=node_modules --exclude=./.dev --exclude=./.control --exclude=./.turn -cf - . |
    unpack -xf - -C "$stage/src"
  commit=$(cd "$stage/src" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-12)
  version=source
fi
if [[ -z "${release:-}" ]]; then
  [[ "$role" == all || -f "$stage/src/deploy/$role.env.example" ]] || die "that release cannot run only the $role role; choose a newer one"
  commit=${commit:-$(git -C "$stage/src" rev-parse --short=12 HEAD)}
  version=${version:-$commit}
  version=${version//[^A-Za-z0-9._-]/-}
  release=$PREFIX/releases/$version-$commit
fi
if [[ ! -f "$release/.complete" ]]; then
  rm -rf -- "$release"
  mv -T "$stage/src" "$release"
  (
    cd "$release"
    if [[ "$role" != tern ]]; then
      export MEDIASOUP_WORKER_BIN=$release/node_modules/mediasoup/worker/out/Release/mediasoup-worker
      ONNXRUNTIME_NODE_INSTALL=skip yarn install --frozen-lockfile --non-interactive --silent
      ./scripts/fetch-mediasoup.sh
      yarn --silent build
    fi
    if has tern; then
      coturn_key=$( (cat scripts/turn-sources.json scripts/build-coturn.sh; printf '%s\n%s\n' "${TURN_USE_SYSTEM_OPENSSL:-0}" "$(uname -m)") | sha256sum | cut -c1-16 )
      coturn_home=$VENDOR/coturn-$coturn_key
      if [[ ! -f "$coturn_home/.complete" ]]; then
        (
          trap '[[ -f "$coturn_home/.complete" ]] || rm -rf -- "$coturn_home"' EXIT
          rm -rf -- "$coturn_home"
          TURN_INSTALL_PREFIX=$coturn_home TURN_BUILD_PARENT=$stage ./scripts/build-coturn.sh >"$stage/coturn.log" 2>&1 ||
            { tail -n 40 "$stage/coturn.log" >&2; exit 1; }
          touch "$coturn_home/.complete"
        )
      fi
      ln -sfn "$coturn_home" "$release/.turn"
    fi
    if has control; then
      install -d .control/apps
      git -C .control/apps clone --quiet --filter=blob:none --no-checkout https://github.com/frappe/frappe.git frappe
      git -C .control/apps/frappe checkout --quiet --detach "$FRAPPE_REVISION"
      ln -sfn ../../apps/flock_control .control/apps/flock_control
      uv venv --quiet --python "$PYTHON_VERSION" .control/env
      MYSQLCLIENT_CFLAGS="$(mariadb_config --cflags)" \
        MYSQLCLIENT_LDFLAGS="$(mariadb_config --libs) -Wl,-rpath,$mariadb_home/lib" \
        uv pip install --quiet --python .control/env/bin/python \
        -e .control/apps/frappe -e apps/flock_control -r scripts/control-requirements.lock
    fi
    rm -rf .dev/sources
  )
  chown -R root:root "$release" "$VENDOR"
  chmod -R go-w,a+rX "$release" "$VENDOR"
  touch "$release/.complete"
fi
echo "Release $version${commit:+ ($commit)} at $release"

configure_udp_buffers() {
  local target_recv=${RTC_RECV_BUFFER_SIZE:-8388608} target_send=${RTC_SEND_BUFFER_SIZE:-8388608}
  local min_ceiling=16777216 cur_r cur_w want_r want_w
  [[ "$target_recv" =~ ^[0-9]+$ ]] || target_recv=8388608
  [[ "$target_send" =~ ^[0-9]+$ ]] || target_send=8388608
  want_r=$(( target_recv > min_ceiling ? target_recv : min_ceiling ))
  want_w=$(( target_send > min_ceiling ? target_send : min_ceiling ))
  cur_r=$(sysctl -n net.core.rmem_max 2>/dev/null || echo 0)
  cur_w=$(sysctl -n net.core.wmem_max 2>/dev/null || echo 0)
  [[ "$cur_r" =~ ^[0-9]+$ ]] || cur_r=0
  [[ "$cur_w" =~ ^[0-9]+$ ]] || cur_w=0
  (( cur_r > want_r )) && want_r=$cur_r
  (( cur_w > want_w )) && want_w=$cur_w
  install -d -m 755 /etc/sysctl.d
  cat >/etc/sysctl.d/99-flock.conf <<EOF
net.core.rmem_max = $want_r
net.core.wmem_max = $want_w
EOF
  if [[ -n ${FLOCK_QDISC_MAX_BURST:-} ]]; then
    local current_burst
    if current_burst=$(sysctl -n net.core.qdisc_max_burst 2>/dev/null) && [[ $current_burst =~ ^[0-9]+$ ]]; then
      printf 'net.core.qdisc_max_burst = %s\n' "$(( current_burst > FLOCK_QDISC_MAX_BURST ? current_burst : FLOCK_QDISC_MAX_BURST ))" >>/etc/sysctl.d/99-flock.conf
    else
      echo 'Warning: net.core.qdisc_max_burst unavailable on this host' >&2
    fi
  fi
  chmod 644 /etc/sysctl.d/99-flock.conf
  sysctl -q -p /etc/sysctl.d/99-flock.conf || echo "Warning: could not apply all Flock network settings" >&2
}

request_certificate() {
  local domain domain_args=() tls_grp=flock-tls turn_user=flock-turn
  if [[ -d "$ETC/tls" && "$(stat -c %G "$ETC/tls" 2>/dev/null || true)" == flock ]]; then
    tls_grp=flock
    turn_user=flock
  fi
  cat >"$ETC/renew-hook" <<EOF
#!/bin/sh
set -e
install -o root -g $tls_grp -m 640 /etc/letsencrypt/live/flock/fullchain.pem $ETC/tls/cert.pem
install -o root -g $tls_grp -m 640 /etc/letsencrypt/live/flock/privkey.pem $ETC/tls/key.pem
systemctl reload nginx || true
pkill -USR2 -u $turn_user -x turnserver || true
EOF
  chmod 755 "$ETC/renew-hook"
  for domain in "${certificate_domains[@]}"; do domain_args+=(-d "$domain"); done
  certbot certonly "$@" --cert-name flock "${domain_args[@]}" --non-interactive --agree-tos \
    -m "$LETSENCRYPT_EMAIL" --keep-until-expiring --expand --deploy-hook "$ETC/renew-hook"
  "$ETC/renew-hook"
}

configure_nginx() {
  local port=${SERVER_PORT:-7880} turn_tls=${TURN_TLS_PORT:-5349} webroot=/var/www/flock-acme v6="" listen
  local turn_domain=""
  [[ "$role" != all ]] || turn_domain=${FLOCK_TURN_DOMAIN:-}
  [[ ! -e /proc/net/if_inet6 ]] || v6=1
  install -d -m 755 "$webroot"
  rm -f /etc/nginx/sites-enabled/default
  cat >/etc/nginx/sites-available/flock-http <<EOF
server {
    listen 80;
    ${v6:+listen [::]:80;}
    server_name ${certificate_domains[*]};
    location /.well-known/acme-challenge/ { root $webroot; }
    location / { return 301 https://\$host\$request_uri; }
}
EOF
  ln -sfn /etc/nginx/sites-available/flock-http /etc/nginx/sites-enabled/flock-http
  nginx -t -q
  systemctl reload-or-restart nginx

  request_certificate --webroot -w "$webroot"

  if [[ -n "$turn_domain" ]]; then
    listen="listen 127.0.0.1:8443 ssl http2;"
    cat >/etc/nginx/flock-stream.conf <<EOF
stream {
    map \$ssl_preread_server_name \$flock_upstream {
        $turn_domain 127.0.0.1:$turn_tls;
        default 127.0.0.1:8443;
    }
    server {
        listen 443;
        ${v6:+listen [::]:443;}
        ssl_preread on;
        proxy_pass \$flock_upstream;
    }
}
EOF
    grep -q 'include /etc/nginx/flock-stream.conf;' /etc/nginx/nginx.conf ||
      printf '\ninclude /etc/nginx/flock-stream.conf;\n' >>/etc/nginx/nginx.conf
  else
    listen="listen 443 ssl http2;${v6:+ listen [::]:443 ssl http2;}"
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
    server_name $FLOCK_DOMAIN;
    ssl_certificate /etc/letsencrypt/live/flock/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/flock/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    client_max_body_size 1m;
    location = /metrics { return 404; }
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

write_database_config() {
  local pool pool_max
  pool=${CONTROL_DB_BUFFER_POOL_SIZE:-512M} pool_max=${CONTROL_DB_BUFFER_POOL_MAX:-2G}
  cat >"$stage/mariadb.cnf" <<EOF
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
server-id=1
log-bin=$STATE/mariadb-binlog/mariadb-bin
log-bin-index=$STATE/mariadb-binlog/mariadb-bin.index
binlog-format=ROW
binlog-row-image=MINIMAL
binlog-annotate-row-events=0
sync-binlog=1
expire-logs-days=7
max-binlog-size=100M

[client]
socket=$STATE/run/mariadb.sock
port=3320
EOF
  cmp -s "$stage/mariadb.cnf" "$ETC/mariadb.cnf" || install -m 644 "$stage/mariadb.cnf" "$ETC/mariadb.cnf"
}

prepare_speech
prepare_recording
log 'Writing service configuration'
! has control || write_database_config
[[ "$role" == control ]] || configure_udp_buffers
install_units

db_root() {
  local password=""
  [[ ! -f "$ETC/mariadb-root-password" ]] || password=$(cat "$ETC/mariadb-root-password")
  MYSQL_PWD=$password "$1" --defaults-file="$ETC/mariadb.cnf" --user=root "${@:2}"
}
wait_for_database() {
  for _ in {1..150}; do db_root mariadb-admin ping >/dev/null 2>&1 && return 0; sleep .2; done
  die 'MariaDB did not start; see journalctl -u flock-mariadb'
}
site_config() {
  printf '{"redis_cache":"%s","redis_queue":"%s"%s}\n' "$redis" "$redis" "${1:-}" | write_as_flock "$sites/common_site_config.json"
}
setup_control_site() {
  local password
  if [[ ! -d "$STATE/mariadb/mysql" ]]; then
    log 'Initialising the control database'
    rm -f "$ETC/.control-site-installed"
    "$VENDOR/mariadb/scripts/mariadb-install-db" --defaults-file="$ETC/mariadb.cnf" --user=flock \
      --auth-root-authentication-method=normal >"$stage/db-init.log" 2>&1 || { tail -n 40 "$stage/db-init.log" >&2; exit 1; }
  fi
  local db_was_active=0
  systemctl is-active --quiet flock-mariadb.service && db_was_active=1
  systemctl enable --now flock-mariadb.service flock-redis.service >/dev/null
  if (( db_was_active == 0 )); then
    install -m 644 "$ETC/mariadb.cnf" "$ETC/.mariadb.cnf.applied"
    install -m 644 /etc/systemd/system/flock-mariadb.service "$ETC/.mariadb.service.applied"
  fi
  wait_for_database
  if [[ ! -f "$ETC/mariadb-root-password" ]]; then
    (umask 077; openssl rand -hex 32 >"$ETC/mariadb-root-password.new")
    password=$(cat "$ETC/mariadb-root-password.new")
    db_root mariadb <<SQL
DELETE FROM mysql.global_priv WHERE User = '' OR (User = 'root' AND Host NOT IN ('localhost', '127.0.0.1'));
FLUSH PRIVILEGES;
CREATE USER IF NOT EXISTS 'root'@'127.0.0.1';
GRANT ALL PRIVILEGES ON *.* TO 'root'@'127.0.0.1' WITH GRANT OPTION;
ALTER USER 'root'@'localhost' IDENTIFIED BY '$password';
ALTER USER 'root'@'127.0.0.1' IDENTIFIED BY '$password';
SQL
    mv -f "$ETC/mariadb-root-password.new" "$ETC/mariadb-root-password"
  fi

  [[ -e "$PREFIX/current" ]] || switch_to "$release"
  ln -sfn "$PREFIX/current/.control/apps" "$STATE/control/apps"
  ln -sfn "$PREFIX/current/.control/env" "$STATE/control/env"
  sites=$STATE/control/sites
  redis="unix://$STATE/run/redis.sock"
  printf 'frappe\nflock_control\n' | write_as_flock "$sites/apps.txt"
  if [[ ! -f "$ETC/.control-site-installed" && -f "$sites/control.localhost/.flock-installed" && -f "$sites/control.localhost/site_config.json" ]]; then
    (umask 077; : >"$ETC/.control-site-installed")
  fi
  if [[ -f "$ETC/.control-site-installed" && ! -f "$sites/control.localhost/site_config.json" ]]; then
    die "control site marker exists ($ETC/.control-site-installed) but $sites/control.localhost/site_config.json is missing; restore with flockctl restore"
  fi
  if [[ ! -f "$ETC/.control-site-installed" ]]; then
    log 'Creating the control site'
    systemctl stop flock-control.service 2>/dev/null || true
    trap 'site_config; rm -rf -- "$stage"' EXIT
    site_config ",\"root_password\":\"$(cat "$ETC/mariadb-root-password")\",\"admin_password\":\"$(openssl rand -hex 32)\""
    [[ ! -d "$sites/control.localhost" ]] || as_flock rm -rf -- "$sites/control.localhost"
    (cd "$sites" && as_flock "$STATE/control/env/bin/python" -m frappe.utils.bench_helper frappe new-site control.localhost \
      --db-host 127.0.0.1 --db-port 3320 --db-root-username root --force \
      --install-app flock_control) >"$stage/new-site.log" 2>&1 || { tail -n 40 "$stage/new-site.log" >&2; exit 1; }
    as_flock touch "$sites/control.localhost/.flock-installed"
    (umask 077; : >"$ETC/.control-site-installed")
  fi
  site_config
  trap 'rm -rf -- "$stage"' EXIT
}
! has control || setup_control_site

if ((${#certificate_domains[@]})); then
  log 'Configuring TLS'
  if [[ "$role" == tern ]]; then request_certificate --standalone; else configure_nginx; fi
fi

if (( drain == 1 )); then
  drain_gateway
fi

log 'Starting Flock'
previous=$(readlink "$PREFIX/current" || true)
switch_to "$release"
set +e
(set -e; ! has control || { restart_changed_database; /usr/local/sbin/flockctl migrate; }; restart_app)
started=$?
set -e
if (( started != 0 )); then
  if [[ -n "$previous" && "$previous" != "$release" ]]; then
    echo 'Starting the new release failed; switching back' >&2
    stop_unsupported "$previous"
    /usr/local/sbin/flockctl rollback || "$previous/deploy/install.sh" --activate "$previous" || true
  fi
  die 'install failed; see journalctl -u "flock-*"'
fi
systemctl enable flock.target >/dev/null
! has control || systemctl enable --now flock-backup.timer flock-binlog-archive.timer flock-retention.timer >/dev/null
configure_telemetry
echo
echo "Flock $version is running."
[[ "$role" != tern ]] || { echo "Copy $ETC/turn-secret to $ETC/turn-secret on each Media Node"; exit 0; }
if [[ -n "${FLOCK_DOMAIN:-}" ]]; then echo "Gateway: https://$FLOCK_DOMAIN"; else echo "Gateway: http://127.0.0.1:${SERVER_PORT:-7880} (put a TLS proxy in front)"; fi
case "$role" in
  control) echo 'Add a Media Node with: flockctl node secret <name>' ;;
  media)
    /usr/local/sbin/flockctl status
    echo 'Check it on the Control host with: flockctl node list'
    ;;
esac
! has control || echo 'Create a project with: flockctl project create <name>'
