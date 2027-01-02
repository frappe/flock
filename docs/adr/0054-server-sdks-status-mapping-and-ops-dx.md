# 0054: Server SDKs, HTTP status mapping, and operational DX

Track 6A ships thin server SDKs alongside backwards-compatible gateway HTTP semantics and self-hosted operational improvements.

## Server SDKs

Provide `@frappe/flock-server` (TypeScript, renamed in [ADR 0080](0080-one-call-object-for-apps.md)) and `sdks/python` (stdlib-only Python) for backend grant minting, room/session lifecycle, webhooks, and artifact management without pulling browser media dependencies onto application servers.

## HTTP status mapping and per-worker metrics

`httpStatusForErrorCode` in `packages/server/src/index.ts` maps `not_found` to `404`, `e2ee_unsupported` to `422`, project quota/budget limits (`project_*_limit`, `project_budget_exceeded`) to `429`, and control/capacity unavailability (`control_unavailable`, `recording_*`, `capture_*`, `processing_*`, `replacement_unavailable`) to `503`. All other auth/policy errors (including `invalid_credentials`, `scope_mismatch`, `action_denied`, `project_suspended`, `provisioning_busy`) remain `403` to preserve backwards compatibility with existing `suite` credential-rotation checks.

`GET /metrics` appends per-worker Prometheus gauges (`flock_worker_available`, `flock_worker_participants`, `flock_worker_video_consumers`, `flock_worker_transports`, `flock_worker_producers`, `flock_worker_consumers`, `flock_worker_cpu_percent`, `flock_worker_max_rss_bytes`) directly from the cached `workerObservations()` snapshot with zero extra RPCs, omitting nullable samples when `null`.

## Operations and portable dev scripts

- Cache coturn under `$VENDOR/coturn-<hash>` keyed by `scripts/turn-sources.json`, `scripts/build-coturn.sh`, `TURN_USE_SYSTEM_OPENSSL`, and host arch, building directly into `TURN_INSTALL_PREFIX=$coturn_home` so the baked `RPATH` stays valid, writing `$coturn_home/.complete` only after build success (removing partial directories on failure or signal), and symlinking `$release/.turn`.
- Install and enable hourly `flock-retention.timer` running `flockctl retention` (`flock_control.metering.retention.run`).
- Support `flockctl upgrade --drain [--drain-timeout <sec>]` (default `300s`, with `--drain-timeout` implying `--drain`, also honored on `--activate`) in `deploy/flockctl` and `deploy/install.sh` to wait while `flock-gateway.service` is active until `flock_rooms_active` and `flock_peers_active` reach `0` before switching releases, retrying transient scrape failures and aborting non-zero on timeout without switching or restarting.
- Resolve MariaDB, Redis shared libs, and `cloudflared` dynamically via `CONTROL_MARIADB_HOME`, `CONTROL_REDIS_LIBS`, `PATH` (resolving symlinks), `/usr/sbin`, `/opt/flock/vendor/mariadb`, and `CLOUDFLARED_BIN` in `scripts/control-bench.sh` and `scripts/dev.sh` instead of personal workspace paths.
