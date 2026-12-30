#!/usr/bin/env bash
# Runs Datum's own agent installer for this host, with Flock's role file. `flockctl datum-agent` calls it
# every hour with Control's datum-token answer on stdin. It does nothing until the token or a setting changes.
#   deploy/datum-agent.sh          install the agent, or give it a new token
#   deploy/datum-agent.sh remove   stop it and delete its token
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DATUM_COMMIT=a08c5555f080ecf9ab969374e3891dafe8bffe55
DATUM_SHA256=49c063c3acdde61a6a623031baa7300744b5f8dbbd5e680a3480bc62d1132dd7
ETC=${FLOCK_ETC:-/etc/flock}
VENDOR=${FLOCK_PREFIX:-/opt/flock}/vendor
VECTOR_ETC=${FLOCK_VECTOR_ETC:-/etc/vector}
UNITS=${FLOCK_UNITS:-/etc/systemd/system}
timer=flock-datum-agent.timer
applied=$ETC/datum-agent
die() { printf 'flock datum agent: %s\n' "$*" >&2; exit 1; }
unit_exists() { systemctl cat "$1" >/dev/null 2>&1; }
vector_exists() { command -v vector >/dev/null || unit_exists vector.service; }

[[ "${1:-}" != remove ]] || ! unit_exists "$timer" || systemctl disable --quiet --now "$timer"
exec 9>"$ETC/.datum-agent.lock"
flock --wait "${FLOCK_LOCK_WAIT:-120}" 9 || die 'another run is still busy; try again when it ends'
vector_exists || rm -f "$applied"
state=$(cat "$applied" 2>/dev/null || true)

if [[ "${1:-}" == remove ]]; then
  [[ -n "$state" && "$state" != removed ]] || exit 0
  rm -f "$VECTOR_ETC/datum.env" "$VECTOR_ETC/role.env"
  ! unit_exists vector.service || systemctl disable --quiet --now vector.service
  rm -f "$UNITS/vector.service.d/datum.conf"
  systemctl daemon-reload
  echo removed >"$applied"
  exit 0
fi

systemctl is-enabled --quiet "$timer" || die 'the agent is off; set FLOCK_DATUM_AGENT=1 and run the installer again'
if vector_exists && { [[ -z "$state" ]] || { [[ "$state" == removed ]] && systemctl is-enabled --quiet vector.service; }; }; then
  die 'this host already runs Vector for something else'
fi
answer=$(python3 -c '
import json, os, re, sys
from urllib.parse import urlsplit
try:
    answer = json.load(sys.stdin)
    assert isinstance(answer, dict)
except (ValueError, AssertionError):
    sys.exit("Control gave no Datum token")
if "token" not in answer:
    code = answer.get("code")
    sys.exit(f"Control gave no Datum token: {code}")
url, token = answer.get("url"), answer["token"]
try:
    parts = urlsplit(url if isinstance(url, str) else "")
    host, port = parts.hostname, parts.port
except ValueError:
    host = None
local = host in ("127.0.0.1", "::1", "localhost") and parts.scheme == "http"
if not (host and (parts.scheme == "https" or local)) or not re.fullmatch(r"[A-Za-z0-9:/._\[\]-]+", url):
    sys.exit("Control gave a Datum URL that cannot be used")
pinned = os.environ.get("FLOCK_DATUM_URL", "").strip().rstrip("/")
if pinned and url.rstrip("/") != pinned:
    sys.exit("Control gave a Datum URL that does not match FLOCK_DATUM_URL")
if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9._-]+", token):
    sys.exit("Control gave a Datum token that cannot be used")
print(url, token, sep="\n")
') || exit 1
export DATUM_ENDPOINT=${answer%%$'\n'*} DATUM_TOKEN=${answer#*$'\n'}
export PRODUCT=flock ROLE_ENVIRONMENT="FLOCK_METRICS_URL=${FLOCK_METRICS_URL:-http://127.0.0.1:${SERVER_PORT:-7880}/metrics}"
ROLE_CONFIG=$(cat "$here/datum-role.yaml")
export ROLE_CONFIG

wanted=$(printf '%s\n' "$DATUM_SHA256" "$DATUM_ENDPOINT" "$DATUM_TOKEN" "$ROLE_ENVIRONMENT" "$ROLE_CONFIG" | sha256sum | cut -d' ' -f1)
if [[ "$state" == "$wanted" ]] && systemctl is-active --quiet vector.service; then exit 0; fi

script=$VENDOR/datum-agent-$DATUM_COMMIT.sh
if ! sha256sum --check --strict --status <<<"$DATUM_SHA256  $script" >/dev/null 2>&1; then
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 30 --max-time 120 --output "$script.new" \
    "https://raw.githubusercontent.com/frappe/datum/$DATUM_COMMIT/datum_client/agent/install.sh"
  sha256sum --check --strict --quiet <<<"$DATUM_SHA256  $script.new"
  mv -f "$script.new" "$script"
fi
echo pending >"$applied"
bash "$script" 9>&- || { vector_exists || rm -f "$applied"; exit 1; }
echo "$wanted" >"$applied"
