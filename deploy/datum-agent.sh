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
applied=$ETC/datum-agent
die() { printf 'flock datum agent: %s\n' "$*" >&2; exit 1; }

if [[ "${1:-}" == remove ]]; then
  [[ -e "$applied" ]] || exit 0
  ! systemctl cat vector.service >/dev/null 2>&1 || systemctl disable --quiet --now vector.service
  rm -f "$VECTOR_ETC/datum.env" "$VECTOR_ETC/role.env"
  : >"$applied"
  exit 0
fi

[[ -e "$applied" ]] || ! command -v vector >/dev/null || die 'this host already runs Vector for something else'
answer=$(python3 -c '
import json, re, sys
from urllib.parse import urlsplit
try:
    answer = json.load(sys.stdin)
    assert isinstance(answer, dict)
except (ValueError, AssertionError):
    sys.exit("Control gave no Datum token")
if "token" not in answer:
    code = answer.get("code")
    sys.exit(f"Control gave no Datum token: {code}")
url, token = str(answer["url"]), str(answer["token"])
parts = urlsplit(url)
local = parts.scheme == "http" and parts.hostname in ("127.0.0.1", "::1", "localhost")
if not (parts.scheme == "https" or local) or not re.fullmatch(r"[A-Za-z0-9:/._\[\]-]+", url):
    sys.exit("Control gave a Datum URL that cannot be used")
if not re.fullmatch(r"[A-Za-z0-9._-]+", token):
    sys.exit("Control gave a Datum token that cannot be used")
print(url, token, sep="\n")
') || exit 1
export DATUM_ENDPOINT=${answer%%$'\n'*} DATUM_TOKEN=${answer#*$'\n'}
export PRODUCT=flock ROLE_ENVIRONMENT="FLOCK_METRICS_URL=http://127.0.0.1:${SERVER_PORT:-7880}/metrics"
ROLE_CONFIG=$(cat "$here/datum-role.yaml")
export ROLE_CONFIG

wanted=$(printf '%s\n' "$DATUM_SHA256" "$DATUM_ENDPOINT" "$DATUM_TOKEN" "$ROLE_ENVIRONMENT" "$ROLE_CONFIG" | sha256sum | cut -d' ' -f1)
if [[ "$(cat "$applied" 2>/dev/null)" == "$wanted" ]] && systemctl is-active --quiet vector.service; then exit 0; fi

script=$VENDOR/datum-agent-$DATUM_COMMIT.sh
if ! sha256sum --check --strict --status <<<"$DATUM_SHA256  $script" >/dev/null 2>&1; then
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 30 --max-time 120 --output "$script.new" \
    "https://raw.githubusercontent.com/frappe/datum/$DATUM_COMMIT/datum_client/agent/install.sh"
  sha256sum --check --strict --quiet <<<"$DATUM_SHA256  $script.new"
  mv -f "$script.new" "$script"
fi
: >"$applied"
bash "$script"
echo "$wanted" >"$applied"
