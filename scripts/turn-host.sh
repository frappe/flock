#!/usr/bin/env bash
# Run a TURN-only host for gateways on other hosts (ADR 0035): supervised
# coturn plus the signed health endpoint. State stays under .dev/.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
unit="flock-turn-$(printf '%s' "$ROOT" | sha256sum | cut -c1-12)"
export FLOCK_PROFILE=public
export FLOCK_DATA_DIR="${FLOCK_DATA_DIR:-$ROOT/.dev/data}"
export TURN_INSTALL_PREFIX="${TURN_INSTALL_PREFIX:-$ROOT/.dev/turn}"
export TURN_PORT="${TURN_PORT:-3478}" TURN_TLS_PORT="${TURN_TLS_PORT:-443}" TURN_CLI_PORT="${TURN_CLI_PORT:-5766}"
health_port="${TURN_HEALTH_PORT:-3480}" health_ip="${TURN_HEALTH_LISTEN_IP:-127.0.0.1}"
probe() {
  local nonce url
  nonce=$(head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n')
  url="http://${health_ip/#0.0.0.0/127.0.0.1}:$health_port/turn-health?nonce=$nonce"
  if [[ -n "${TURN_HEALTH_AUTH_TOKEN:-}" ]]; then
    curl -fsS -K - "$url" <<<"header = \"Authorization: Bearer ${TURN_HEALTH_AUTH_TOKEN}\""
  else
    curl -fsS "$url"
  fi
}
case "${1:-status}" in
  start)
    : "${PUBLIC_IP:?PUBLIC_IP is the TURN host address}" "${TURN_ALLOWED_PEER_IPS:?TURN_ALLOWED_PEER_IPS lists the media hosts}"
    [[ -x "$TURN_INSTALL_PREFIX/bin/turnserver" ]] || { echo 'Run scripts/build-coturn.sh first'; exit 1; }
    mkdir -p .dev
    node scripts/configure-turn.mjs
    systemd-run --user --quiet --collect --unit="$unit" --property=Restart=on-failure --property=KillMode=control-group \
      --working-directory="$ROOT" python3 "$ROOT/scripts/turn-session-supervisor.py" run "$TURN_CLI_PORT" \
      "$FLOCK_DATA_DIR/turn-cli-password" "$ROOT/.dev/turn-health.json" "$TURN_INSTALL_PREFIX/bin/turnserver" "$ROOT/.dev/turnserver.conf"
    health_env_args=()
    if [[ -n "${TURN_HEALTH_AUTH_TOKEN:-}" ]]; then
      export TURN_HEALTH_AUTH_TOKEN
      health_env_args+=(--setenv=TURN_HEALTH_AUTH_TOKEN)
    fi
    systemd-run --user --quiet --collect --unit="$unit-health" --property=Restart=always --working-directory="$ROOT" \
      "${health_env_args[@]}" \
      python3 "$ROOT/scripts/turn-health-server.py" "$health_ip" "$health_port" \
      "$FLOCK_DATA_DIR/turn-secret" "$ROOT/.dev/turn-health.json"
    for _ in {1..50}; do
      grep -q '"ready"' <<<"$(probe 2>/dev/null || true)" && break
      sleep .2
    done
    exec "$0" status
    ;;
  stop) systemctl --user stop "$unit" "$unit-health" 2>/dev/null || true; echo 'TURN host stopped' ;;
  status)
    for u in "$unit" "$unit-health"; do echo "$u $(systemctl --user is-active "$u" 2>/dev/null || true)"; done
    probe 2>/dev/null || echo 'health endpoint unreachable'; echo
    ;;
  *) echo 'Usage: scripts/turn-host.sh start|stop|status'; exit 2 ;;
esac
