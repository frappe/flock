# Gateway Health & Metrics Runbook

This runbook maps gateway `/health` states and Prometheus `/metrics` gauges to operator checks and remediation steps.

## Endpoints

- `GET /health` — JSON health snapshot. Returns HTTP `200` for `ok` and `degraded`, HTTP `503` for `authority_unavailable`. On worker observation timeout, `workers` is `null` (distinct from an empty array). `eventLoopLagMs.{p50,p99,max}` reflects a rolling 10 s window (`loopDelay.reset()`), while `eventLoopLagMs.lifetimeMax` records the process lifetime high-water mark.
- `GET /health/ready` — Readiness probe for load balancers. Returns HTTP `200` when `authorityAvailable == true` and `liveWorkers > 0`; returns HTTP `503` when the authority supervisor is unavailable or every execution worker slot is dead.
- `GET /v1/health` — Public. `200` with `{"status":"ok"}` when the gateway reaches Control and Control reaches its database, otherwise `503` with `{"status":"unavailable"}`. The answer is up to 5 seconds old. A Media Node answers `404`. Use it for monitoring from outside.
- `GET /metrics` — Prometheus text exposition (`text/plain; version=0.0.4`). Restricted to loopback callers unless `FLOCK_METRICS_ALLOW_REMOTE=1`.

## `/health` Status Matrix

| `status` | HTTP (`/health` / `/health/ready`) | Meaning | Operator Action |
|---|---|---|---|
| `ok` | 200 / 200 | Authority supervisor live and at least one mediasoup worker slot `available`. | Monitor windowed `eventLoopLagMs.p99`, `turnAvailable`, `stuckNativeClosures`, and `metering.rejected`. |
| `degraded` | 200 / 503 | Authority supervisor live, but zero mediasoup worker slots are live (all dead or respawning). | Inspect `workers[]`; check host ulimits, UDP ports (`ss -uan`), and Control reachability. Drain traffic if no slot becomes live within 30 s. |
| `authority_unavailable` | 503 / 503 | Independent deadline watchdog / heartbeat thread exited or failed. Gateway has failed closed (`replacement_unavailable`). | Verify `status` returns to `ok` within ~5 s. If it stays `503`, check gateway stderr for `Media authority supervisor` errors and Control `/internal/v1/health`. Drain traffic from this node until `status == "ok"`. |

With `FLOCK_GATEWAY_MODE=api` a gateway has no media Workers. It reports `degraded` with 503 when its metering spool is down, and only the metering, transcription and recording metrics exist.

## Key Alarms & Thresholds

- **`flock_event_loop_lag_alarm == 1` (`eventLoopLagMs.p99 > 100 ms`)**:
  - Gateway emits a rate-limited `event_loop_lag_alarm` log entry.
  - Check `flock_process_resident_memory_bytes`, active room/peer counts (`flock_rooms_active`, `flock_peers_active`), and disk I/O latency.
  - Prolonged lag > 400 ms approaches the 500 ms `FLOCK_RESOURCE_CLOSE_MARGIN_MS` watchdog margin; shed new room placement or scale horizontally before deadline enforcement triggers worker SIGKILL.
- **`flock_stuck_native_closures > 0`**:
  - A peer closure has been pending drain or the native barrier for more than 10 s. Gateway emits a rate-limited `stuck_native_closure_alarm` log entry.
  - Check gateway stderr for wedged RPCs, the offending connection id, and mediasoup worker health; restart the affected worker slot if its channel no longer answers.
- **`turnAvailable == false` (`turn.status == "unavailable"`)**:
  - Relay-only participants cannot connect. Check coturn (`./scripts/dev.sh status` or Tern health endpoint) and TURN credential/listener configuration.
- **`metering.rejected != null`**:
  - Head-of-line metering checkpoint was rejected by Control. Do not delete the SQLite spool. Follow the exact `quarantineCommand` emitted in `/health` (`scripts/quarantine-checkpoint.py`) after inspecting the rejected checkpoint. The gateway retries it at growing gaps, so delivery resumes within 30 s of the quarantine.
- **`flock_metering_pending` rising steadily**:
  - Control `/internal/v1/usage-checkpoints` is slow or unreachable. Check Control gunicorn worker pool (`CONTROL_WORKERS`, default 6), MariaDB slow query log, and network connectivity between gateway and Control.
- **`flock_transcription_healthy_workers == 0` / `flock_recording_healthy_workers == 0` while jobs queued**:
  - Processing worker pool is down or partitioned. Inspect worker process logs and `FLOCK_TRANSCRIPTION_HEALTH_FILE` (if configured).
- **`flock_recording_gc_quarantined > 0` (`flock_recording_gc_error_rows > 0`)**:
  - A recording row failed attempt/artifact cleanup 5 consecutive ticks (`MAX_GC_FAILURES`) due to a non-contention error (corrupt JSON metadata, filesystem permission error, or unremovable artifact directory) and was moved to `attempt_gc = 2` or `cleaned = 2` so it cannot starve other recordings.
  - Inspect quarantined rows (`SELECT capture, run, outcome, cleaned, attempt_gc, gc_failures, retained, source_bytes FROM jb_recording WHERE attempt_gc = 2 OR cleaned = 2`), check the corresponding directory under `$FLOCK_DATA_DIR/recordings/<capture>` and Control stderr logs (`Recording attempt GC error` / `Recording cleanup error`), fix or remove the bad files/metadata, then release quarantine (`UPDATE jb_recording SET attempt_gc = IF(attempt_gc = 2, 0, attempt_gc), cleaned = IF(cleaned = 2, 0, cleaned), gc_failures = 0 WHERE run = '<run>'`) so the next `recording-maintain` tick completes cleanup and reclaims quota.

## Joins and Media Quality

- **`flock_joins_total{result}`** counts join requests since the gateway started. Alert on `failed`. Each one also logs `join_failed` with its `code`:
  - `control_unavailable`: Control did not answer. Check `flockctl logs control`.
  - `metering_unavailable`: the metering spool is down. Check `flock_metering_spool_alive`.
  - `replacement_unavailable`, `fence_required`, `lease_expired`, `media_capacity`: no media Worker could take the call. Check `flock_workers_available`.
  - `internal_error`: a bug. Read `message`.
  - `refused` (expired grant, full room, ban), `retry` (busy room) and `abandoned` (the client left first) are not gateway faults. A sudden rise in `retry` or `abandoned` means joins are slow.
- **`flock_publications_degraded` / `flock_publications_active`** is the share of sending streams that lose packets on the way to the gateway. One is a person's network. Many at once is the host's network or CPU.
- **`flock_turn_available == 0`**: TURN is configured but not answering. It is `1` when TURN is not configured.

## Metrics from Control

Control posts these to Datum itself every minute, so they are not on `/metrics`.

- **`flock_node_up{node,status} == 0`** with `status="active"`: the Media Node sent no heartbeat for 15 seconds, or was stopped without being drained. Calls move to other nodes. Check the gateway on that node.
- **`flock_recordings_finished_last_hour{outcome="failed"}`**: a recording gave up after its retries. Check `flockctl logs recording`.
- **`flock_transcripts_finished_last_hour{outcome="failed"}`**: the speech gateway recognised nothing. Check `flockctl logs transcription` and the gateway's key and credit. `no_audio` means nobody spoke.
- **`flock_scheduled_jobs_failed_last_hour{job}`**: read the job's Scheduled Job Log on the Control site.
- **`flock_backup_age_seconds`** over a day and a half: the nightly backup failed. Check `journalctl -u flock-backup`. Before the first backup, it is the time since installation. Pilot reports its own backups.
- **No metrics from `flock:control`**: Control is down, or its telemetry is. Look for `telemetry_push_failed` in `journalctl -u flock-telemetry`, or in the scheduler's log on a Pilot bench.

## The Datum Agent

With `FLOCK_DATUM_AGENT=1`, Vector sends the host's metrics, journal warnings and the gateway metrics listed in `deploy/datum-role.yaml`.

- **A host sends nothing**: run `sudo flockctl datum-agent`. It says why Control gave no token. `telemetry_disabled` means that Control has no `FLOCK_DATUM_URL`, and `telemetry_unavailable` that Central refused or did not answer. Otherwise read `journalctl -u vector`.
- **Only `flock_*` is missing**: the gateway does not answer on `/metrics`. Check `flockctl status`.
- **`datum_agent_dropped_events_total`** grows: Vector lost data. `reason` is `cap` for more than 1,000 log lines a minute from one service.

### Tern Nodes

- **`flock_tern_ready == 0`**: the relay does not run, or its session scanner stalled. Read `sudo flockctl logs turn`.
- **`flock_tern_sessions`** counts the relay sessions in use. Tern allows 12,000, or one for each relay port if there are fewer.
- **A Tern Node sends nothing**: run `sudo flockctl datum-agent` on it. `invalid_node_credentials` means that `/etc/flock/tern-secret` was replaced or retired, and `invalid_fleet_credentials` that Control needs an upgrade.

## Log Severity

Under systemd, errors, warnings and other lines have journal priorities 3, 4 and 6. Read only problems with `journalctl -u flock-gateway -p warning`.

## Connection Log Events

One JSON line per event, keyed by `connection`. `transport` is `send`, `recv`, `recv-audio` or `recv-video`. See [ADR 0060](../adr/0060-connection-diagnostics.md).

| `event` | Meaning |
|---|---|
| `connection_leave`, `signaling_recovery_start` | When a socket closed, `code`, `closed_by` (`client`, `gateway`, or `lost` for a drop without a close message) and `cause` say why. Gateway causes: `slow_consumer_buffer`, `slow_consumer_queue`, `ping_timeout`, `internal_error`. |
| `media_gap_start`, `media_gap_end` | An unmuted microphone or camera sent nothing for 1.5 s or more. `gap_ms` is the full gap. Everyone receiving this participant is affected. |
| `media_loss` | A published stream is losing packets on its way to the gateway: `source`, `loss_percent`, `score` (10 is best). |
| `screen_view_end` | A viewer stopped receiving a screen share. `picture_requests` counts how often they asked for a full picture, and `stuck_ms` how long they kept asking without a 2 s break. A healthy view has a few requests and `stuck_ms` near 0. A stuck viewer asks several times a second. The SDK subscribes again when a share stalls, so one viewer can log several views: add them up by `connection`. |
| `media_disconnected`, `media_reconnected` | ICE lost the transport, then recovered after `down_ms`. |
| `media_path_changed` | The client moved to another address or protocol, for example from Wi-Fi to mobile data. |
| `media_transport_replaced` | The client rebuilt this transport. |
| `media_dtls_failed` | The media encryption handshake failed. |

For transmit queue drops on single-queue Linux hosts, see [single-queue egress](single-queue-egress.md).
