#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
# setsid/nohup do not escape an agent's systemd cgroup. Keep the local stack
# in its own user service so ending the invoking agent cannot kill every daemon.
unit="flock-dev-$(printf '%s' "$ROOT" | sha256sum | cut -c1-12)"
control_ready() {
  [[ "${FLOCK_CONTROL_SERVICE:-0}" == 1 ]] && ./scripts/control-bench.sh check >/dev/null 2>&1
}
if [[ "${1:-status}" == start && "${FLOCK_SERVICE:-0}" != 1 ]]; then
  # Shared control services must live outside this media-only transient unit.
  control_ready || ./scripts/control-bench.sh start
  launch_env=(FLOCK_SERVICE=1)
  for name in FLOCK_CONTROL_SERVICE FLOCK_GATEWAY_MODE FLOCK_SIGNALING_URL FLOCK_MEDIA_NODES FLOCK_METERING_MAX_CURSORS FLOCK_PROCESSING_POOL FLOCK_PROCESSING_PORT FLOCK_PROCESSING_URL FLOCK_WEBHOOK_ALLOW_PRIVATE PATH LD_LIBRARY_PATH FLOCK_PROFILE PUBLIC_IP RTC_LISTEN_IP RTC_ANNOUNCED_IP SERVER_PORT DEMO_PORT RTC_PORT FLOCK_WORKERS FLOCK_ROOM_PARTICIPANT_LIMIT FLOCK_ROOM_WORKER_PARTICIPANT_LIMIT FLOCK_WORKER_BUSY_CPU_PERCENT RTC_MIN_PORT RTC_MAX_PORT RTC_RECV_BUFFER_SIZE RTC_SEND_BUFFER_SIZE RTC_UDP_BUFFER_POLICY FLOCK_DATA_DIR FLOCK_RECORDING_REALM CONTROL_URL CONTROL_PORT CONTROL_DB_PORT CONTROL_REDIS_PORT CONTROL_MARIADB_HOME CONTROL_REDIS_LIBS FLOCK_CREDENTIALS TURN_PORT TURN_TLS_PORT TURN_CLI_PORT TURN_MIN_PORT TURN_MAX_PORT TURN_LISTEN_IP TURN_INSTALL_PREFIX TURN_URLS TURN_HEALTH_URL TURN_SECRET_FILE PUBLIC_ORIGIN CLOUDFLARED_BIN TUNNEL_METRICS_PORT; do
    [[ ! -v "$name" ]] || launch_env+=("$name=${!name}")
  done
  systemd-run --user --quiet --collect --unit="$unit" --property=Type=oneshot --property=RemainAfterExit=yes --property=KillMode=control-group --property=TimeoutStopSec=10s \
    env "${launch_env[@]}" "$ROOT/scripts/dev.sh" "$@"
  exec "$ROOT/scripts/dev.sh" status
fi
mkdir -p .dev
# Size the live/unretired source budget explicitly. Retirement requires a
# committed terminal receipt and leaves a durable identity fence.
export FLOCK_METERING_MAX_CURSORS="${FLOCK_METERING_MAX_CURSORS:-1000000}"
export FLOCK_PROFILE="${FLOCK_PROFILE:-loopback}"
if [[ "${2:-}" == --public ]]; then export FLOCK_PROFILE=public; fi
[[ "$FLOCK_PROFILE" == public ]] || export FLOCK_WEBHOOK_ALLOW_PRIVATE="${FLOCK_WEBHOOK_ALLOW_PRIVATE:-1}"
export TURN_PORT="${TURN_PORT:-3478}" TURN_TLS_PORT="${TURN_TLS_PORT:-5349}" TURN_CLI_PORT="${TURN_CLI_PORT:-5766}"
if [[ "$FLOCK_PROFILE" == public ]]; then
  : "${PUBLIC_IP:?PUBLIC_IP is required for --public}"
  export PUBLIC_IP
  export RTC_LISTEN_IP="${RTC_LISTEN_IP:-0.0.0.0}" RTC_ANNOUNCED_IP="${RTC_ANNOUNCED_IP:-$PUBLIC_IP}"
fi
export SERVER_PORT="${SERVER_PORT:-7880}" DEMO_PORT="${DEMO_PORT:-7881}" RTC_PORT="${RTC_PORT:-50000}"
export FLOCK_DATA_DIR="${FLOCK_DATA_DIR:-$ROOT/.dev/data}"
export CONTROL_URL="${CONTROL_URL:-http://127.0.0.1:${CONTROL_PORT:-8020}}"
export TURN_INSTALL_PREFIX="${TURN_INSTALL_PREFIX:-$ROOT/.dev/turn}"
export TURN_HEALTH_FILE="$ROOT/.dev/turn-health.json"
export FLOCK_CREDENTIALS="${FLOCK_CREDENTIALS:-$FLOCK_DATA_DIR/backend-alpha.json}"
running() {
  local name="$1" pid expected_cwd cmdline
  [[ -f ".dev/$name.pid" ]] || return 1
  pid=$(cat ".dev/$name.pid")
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null || return 1
  [[ -r "/proc/$pid/cmdline" ]] || return 1
  expected_cwd="$ROOT"
  [[ "$name" != demo ]] || expected_cwd="$ROOT/examples/two-person"
  [[ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" == "$expected_cwd" ]] || return 1
  cmdline=$(tr '\0' ' ' < "/proc/$pid/cmdline")
  case "$name:$cmdline" in
    'server:node packages/server/dist/index.js '|'demo:node backend.mjs '|"turn:$ROOT/.dev/turn/bin/turnserver -c $ROOT/.dev/turnserver.conf "|turn:python3\ "$ROOT/scripts/turn-session-supervisor.py own "*" $ROOT/.dev/turnserver.conf "|turn:python3\ "$ROOT/scripts/turn-session-supervisor.py run "*" $ROOT/.dev/turnserver.conf "|tunnel:*cloudflared*"--url http://127.0.0.1:$DEMO_PORT"*) return 0 ;;
    *) return 1 ;;
  esac
}
stop() {
  for name in demo server tunnel turn; do
    if running "$name"; then
      pid=$(cat ".dev/$name.pid")
      kill "$pid"
      # Metering drains durable checkpoints before closing native Workers.
      for _ in {1..450}; do running "$name" || break; sleep .1; done
      if running "$name"; then
        echo "$name exceeded 45s graceful shutdown; escalating owned process $pid"
        kill -KILL "$pid"
        for _ in {1..50}; do running "$name" || break; sleep .1; done
      fi
      if running "$name"; then echo "$name still alive; retaining PID file"; return 1; fi
    fi
    rm -f ".dev/$name.pid"
  done
}
case "${1:-status}" in
  start)
    if running server || running demo || running turn || running tunnel; then echo 'Stack already running; use status or stop'; exit 1; fi
    [[ -f examples/two-person/dist/index.html ]] || { echo 'Run yarn install && yarn setup first'; exit 1; }
    # Verify ports before starting anything; never attach to someone else’s listener.
    export CHECK_TURN=0
    [[ -n "${TURN_HEALTH_URL:-}" || ! -x "$TURN_INSTALL_PREFIX/bin/turnserver" ]] || export CHECK_TURN=1
    node scripts/check-ports.mjs
    control_ready || ./scripts/control-bench.sh start
    for _ in {1..100}; do [[ -f "$FLOCK_DATA_DIR/backend-alpha.json" ]] && break; sleep .1; done
    trap 'stop' ERR
    if [[ -n "${TURN_HEALTH_URL:-}" ]]; then
      # A separate TURN host (scripts/turn-host.sh) shares this secret and publishes its health.
      export TURN_SECRET_FILE="${TURN_SECRET_FILE:-$FLOCK_DATA_DIR/turn-secret}"
      [[ -s "$TURN_SECRET_FILE" && -n "${TURN_URLS:-}" ]] || { echo 'Remote TURN needs TURN_URLS and the TURN host secret in TURN_SECRET_FILE'; exit 1; }
    elif [[ -x "$TURN_INSTALL_PREFIX/bin/turnserver" ]]; then
      export TURN_SECRET_FILE="$FLOCK_DATA_DIR/turn-secret"
      export TURN_URLS="${TURN_URLS:-turn:${PUBLIC_IP:-127.0.0.1}:$TURN_PORT?transport=udp,turn:${PUBLIC_IP:-127.0.0.1}:$TURN_PORT?transport=tcp,turns:${PUBLIC_IP:-127.0.0.1}:$TURN_TLS_PORT?transport=tcp}"
      node scripts/configure-turn.mjs
      rm -f "$TURN_HEALTH_FILE"
      setsid nohup python3 "$ROOT/scripts/turn-session-supervisor.py" run "$TURN_CLI_PORT" "$FLOCK_DATA_DIR/turn-cli-password" "$TURN_HEALTH_FILE" "$TURN_INSTALL_PREFIX/bin/turnserver" "$ROOT/.dev/turnserver.conf" >.dev/turn.log 2>&1 < /dev/null & echo $! >.dev/turn.pid
    elif [[ "$FLOCK_PROFILE" == public ]]; then
      echo 'Run scripts/build-coturn.sh first'; exit 1
    fi
    if [[ "$FLOCK_PROFILE" == public && -n "${PUBLIC_ORIGIN:-}" ]]; then
      # A host with its own HTTPS front end (DNS name and certificate) needs no tunnel.
      [[ "$PUBLIC_ORIGIN" =~ ^https://[a-z0-9.-]+(:[0-9]+)?$ ]] || { echo 'PUBLIC_ORIGIN must be https://host[:port]'; stop; exit 1; }
      echo "$PUBLIC_ORIGIN" >.dev/public-url
    elif [[ "$FLOCK_PROFILE" == public ]]; then
      CLOUD="${CLOUDFLARED_BIN:-$(command -v cloudflared || true)}"
      [[ -x "$CLOUD" ]] || { echo 'Set CLOUDFLARED_BIN to a cloudflared executable'; stop; exit 1; }
      setsid nohup "$CLOUD" tunnel --url "http://127.0.0.1:$DEMO_PORT" --no-autoupdate --metrics "127.0.0.1:${TUNNEL_METRICS_PORT:-7890}" >.dev/tunnel.log 2>&1 < /dev/null & echo $! >.dev/tunnel.pid
      for _ in {1..200}; do
        PUBLIC_ORIGIN=$(sed -n 's/.*\(https:\/\/[a-z0-9-]*\.trycloudflare\.com\).*/\1/p' .dev/tunnel.log | head -1)
        [[ -z "$PUBLIC_ORIGIN" ]] || break
        sleep .1
      done
      [[ -n "$PUBLIC_ORIGIN" ]] || { echo 'Tunnel failed: see .dev/tunnel.log'; stop; exit 1; }
      export PUBLIC_ORIGIN
      echo "$PUBLIC_ORIGIN" >.dev/public-url
    else rm -f .dev/public-url; fi
    signaling_origin="${PUBLIC_ORIGIN:-http://127.0.0.1:$SERVER_PORT}"
    export FLOCK_SIGNALING_URL="${FLOCK_SIGNALING_URL:-ws${signaling_origin#http}/signal}"
    setsid nohup node packages/server/dist/index.js >.dev/server.log 2>&1 < /dev/null & echo $! >.dev/server.pid
    for _ in {1..100}; do
      if curl -fsS "http://127.0.0.1:$SERVER_PORT/health" >/dev/null 2>&1; then break; fi
      sleep .1
    done
    curl -fsS "http://127.0.0.1:$SERVER_PORT/health" >/dev/null
    (cd examples/two-person; exec setsid nohup node backend.mjs) >.dev/demo.log 2>&1 < /dev/null & echo $! >.dev/demo.pid
    for _ in {1..50}; do if curl -fsS "http://127.0.0.1:$DEMO_PORT/config" >/dev/null 2>&1; then break; fi; sleep .1; done
    curl -fsS "http://127.0.0.1:$DEMO_PORT/config" >/dev/null
    [[ ! -f .dev/public-url ]] || cat .dev/public-url
    echo "Flock ready: http://127.0.0.1:$DEMO_PORT (logs/PIDs: $ROOT/.dev)"
    ;;
  stop)
    stop
    # Stop/reap the entire owned cgroup, including native Worker children.
    if [[ "$(systemctl --user show "$unit" --property=LoadState --value 2>/dev/null)" == loaded ]]; then
      systemctl --user stop "$unit"
    fi
    state=$(systemctl --user show "$unit" --property=ActiveState --value 2>/dev/null || true)
    [[ "$state" != active && "$state" != deactivating ]] || { echo "Owned unit still $state"; exit 1; }
    # Control DB/Redis are shared with Flock's local Central. Keep them up.
    echo 'Dev stack stopped (owned processes and transient unit reaped)'
    ;;
  status) ./scripts/control-bench.sh status; for name in server demo turn tunnel; do if running "$name"; then echo "$name running PID $(cat ".dev/$name.pid")"; else echo "$name stopped"; fi; done ;;
  *) echo 'Usage: scripts/dev.sh start [--public]|stop|status'; exit 2 ;;
esac
