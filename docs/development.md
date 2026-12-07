# Development

Operator and contributor notes for running Flock locally: the control bench, the gateway, Tern (TURN), tests and CI, configuration, the mediasoup pin, and the isolated Suite pilot. For building an app on Flock, see the [developer guide](developers/README.md).

## Local direct call

First slice of Phase A. Independent Node/mediasoup gateway, core browser SDK, and a demo with its own admission backend. No Suite, Central, Atlas, Docker or sudo required. This is a local development call, not the full Phase A release or a production service.

Initialize the control bench once with `./scripts/control-bench.sh init` (uv, Python 3.14, MariaDB 11.8 and Redis required). `dev.sh start` also initializes it when absent. Run migrations with `./scripts/control-bench.sh migrate` and Python tests with `./scripts/control-bench.sh test`. The independent MariaDB datadir/socket and Frappe site stay in `.dev/control-bench/`. Configuration: `CONTROL_PORT=8020`, `CONTROL_DB_PORT=3320`, `CONTROL_REDIS_PORT=13320`, `CONTROL_MARIADB_HOME` (binary distribution path), `CONTROL_REDIS_LIBS` (optional shared-library path), `CONTROL_URL` (gateway target). Stop before changing ports; rerun init to update Redis config, and update the private site config if changing an existing database port. No other bench state is reused.

From this directory, using Node **24.21.0** and Yarn **1.22.22**:

```bash
./scripts/install.sh
./scripts/dev.sh start
./scripts/dev.sh status
```

Open **http://127.0.0.1:7881** in two browser tabs. Use the same room and different identities, click Join in each, then Camera and Mic. Remote tracks play automatically when browser policy allows; interact with the page to enable audio if necessary. Share screen / Stop sharing and Leave are explicit controls. Rejoin requests a fresh grant. Grants expire after at most five minutes. Raw signaling `renew` consumes a fresh backend-issued grant while old authority is still live; the demo does not automatically renew. The gateway and its independent supervisor enforce sixty-second owner leases. See [Phase B decision](adr/0004-phase-b-authority.md) for qualification limits.

```bash
yarn test
PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 yarn test:browser
./scripts/dev.sh stop
```

`yarn test` uses HTTP 7888 and UDP 50099 (override `TEST_SERVER_PORT` / `TEST_RTC_PORT`) and checks grant verification/scope, a real worker/gateway's cross-project join/read/signaling and expiry behavior, and **installed packed SDK** SSR inertness. `yarn test:browser` requires the stack running. It uses Chromium fake devices, verifies increasing inbound audio/video RTP bytes on both clients, screen-track delivery/removal, leave/rejoin and typed authorization errors. On this Ubuntu 26.04 host, Playwright 1.58.2 does not recognize the platform. Install its pinned browser with `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 yarn playwright install chromium` and use the same override for the test command above. This exercises the Ubuntu 24.04 browser artifact locally; it is not broad Ubuntu 26.04 qualification. On a natively supported host, omit the override. Report missing OS dependencies instead of using sudo.

Pull requests run five check types on Ubuntu 24.04:

| Job | Coverage |
| --- | --- |
| Lint, build and unit tests | `yarn lint` (type-aware Oxlint + anti-slop rules, Ruff 0.14.10, comment policy, type policy, ADR 0003 boundaries, and ShellCheck), `yarn build`, `yarn typecheck`, `yarn knip`, and `yarn test:unit` |
| Node integration | All top-level Node tests via `yarn test`, the control readiness test, and TURN wire tests |
| Python | Control app pytest suite, transcription worker, TURN supervisor and capture decoder tests |
| Browser | Default `yarn test:browser` Playwright suite split across three isolated Chromium runners, each with its own loopback media stack and packed SDK examples |
| Go | `gofmt -l` plus `go vet` and `go test ./...` in each module under `tools/` |

The service jobs provision a disposable native control bench per runner. External Suite/Central pilots, FC v2 deployment checks and opt-in load profiles require their own environments. Add new stack-independent Node files to `scripts/test-unit.sh` for fast feedback; the full Node job discovers all `tests/*.test.ts` files. Weekly and manual security scans in `.github/workflows/security.yml` run `semgrep`, `yarn audit`, and `pip-audit`, and local git hooks in `.pre-commit-config.yaml` run the lint, policy, `shellcheck`, `knip`, `typecheck`, and `pre-commit-hooks` checks before commit.

Logs and PIDs are `.dev/{server,demo}.{log,pid}`. Durable state lives in the standalone Frappe/MariaDB control bench under `.dev/control-bench/`; generated local credentials are in `.dev/data/`. Preserve both across restarts. Do not commit or serve credentials. The local demo admission policy grants alpha membership to any local visitor: replace this with application user authentication before using real users.

Configuration is inherited by `scripts/dev.sh`:

| Variable                        | Default                                       |
| ------------------------------- | --------------------------------------------- |
| `SERVER_PORT`                   | 7880 (loopback HTTP/WebSocket)                |
| `DEMO_PORT`                     | 7881 (loopback demo backend/static page)      |
| `RTC_PORT`                      | 50000 (Worker 0; other Workers use base + index) |
| `FLOCK_WORKERS`             | available CPU cores minus one, minimum one |
| `RTC_MIN_PORT` / `RTC_MAX_PORT` | 51000 / 51999 (internal loopback pipe sockets) |
| `RTC_LISTEN_IP`                 | 127.0.0.1                                     |
| `RTC_ANNOUNCED_IP`              | 127.0.0.1                                     |
| `FLOCK_DATA_DIR`            | repository `.dev/data`                        |
| `FLOCK_CREDENTIALS`         | data directory `backend-alpha.json`           |

Keep the ports distinct. Each Worker has one UDP WebRtcServer and advertises its assigned base-plus-index port; make every configured endpoint port reachable. Production endpoint ports reserve the default TURN relay range 20000–32000, the previous relay range 50200–50478, and the isolated fixture block 50090–50199. Internal demand-owned pipes bind loopback sockets in the auxiliary range. New rooms choose the eligible Worker with the fewest active video Consumers, including pipe Consumers. Existing rooms keep their Router until its Worker is busy. `FLOCK_WORKER_BUSY_CPU_PERCENT` defaults to 70% of one core. New joins then prefer another eligible non-busy Worker already hosting the room before opening a Router elsewhere. If every eligible Worker is busy, placement falls back to room affinity and participant counts. `FLOCK_ROOM_WORKER_PARTICIPANT_LIMIT` defaults to 200 and caps reservations plus live Participant Connections per Worker. Production rooms default to 1,000 participants. `FLOCK_ROOM_PARTICIPANT_LIMIT` accepts integers from 2 to 1,000, and the next join receives `room_full`. A full room needs at least five Workers at the default per-Worker limit. See [group-call configuration](specs/group-calls-configuration.md) and [same-host execution](adr/0010-same-host-execution-shards.md). Qualify HTTPS/WSS, NAT and firewall settings before relying on a remote call.

The SDK workspace is compiled and **npm packed** to `artifacts/finch-core-0.1.0.tgz`. The demo is deliberately excluded from Yarn workspaces, has its own package-lock, and installs this file rather than a workspace link. Rebuild with `yarn setup`, which builds and stages `npm ci` inside `.dev/example-install/` without mutating tracked `package-lock.json` files. After updating SDK packages or dependencies (`mediasoup-client`), explicitly refresh the examples' locked dependencies (`npm --prefix examples/two-person install --force ./artifacts/finch-core-0.1.0.tgz`, and similarly for `examples/react-meeting` / `examples/vue-meeting`) and commit updated lockfiles. Record artifacts with `node scripts/manifest.mjs` after validation.

The Linux x64 install verifies the locked upstream mediasoup 3.32.1 npm
bindings and the official kernel-6 Linux x64 Worker. For an offline install,
cache the release archive in `.dev/mediasoup-release/3.32.1` or set
`FLOCK_MEDIASOUP_RELEASE_DIR` to its containing directory. The gateway
supervisor uses Linux pidfds and requires Python 3.13 or later.
See [ADR 0027](adr/0027-mediasoup-fork.md) for the release policy.
To reinstall the exact Worker and bindings from the repository root:

```bash
export MEDIASOUP_WORKER_BIN="$PWD/node_modules/mediasoup/worker/out/Release/mediasoup-worker"
ONNXRUNTIME_NODE_INSTALL=skip yarn install --frozen-lockfile --non-interactive
./scripts/fetch-mediasoup.sh
node scripts/verify-mediasoup-bindings.cjs node_modules/mediasoup
printf '%s  %s\n' 10f54b0ba51e762dbb2b7f636af3650b46f5324f8c69194693671b9fa4873b92 \
  "$MEDIASOUP_WORKER_BIN" | sha256sum --check --strict
```

The control app issues opaque single-use grants using protocol 1. Backend `POST /v1/grants` derives project from its Bearer credential; `GET /v1/projects/:project/rooms/:room` requires a credential belonging to that project. Browser WebSocket `/signal` accepts a single-use grant in a `join` message, never in the URL. Every signaling resource resolves through the connection's authenticated room and ownership maps.

See [the slice decision](adr/0001-phase-a-slice-1.md) for deviations and remaining architectural work, and [the manifest](../artifacts/manifest.json) for exact pins/digests. Existing architecture documents remain the source of the full service requirements.

Architecture references include the [service spec](specs/spec.md), [public contracts](specs/contracts.md), [integration contracts](specs/integration-contracts.md), [safety and recovery](specs/safety-recovery-contract.md), [session lifecycle](specs/live-session-lifecycle.md), [project provisioning](specs/site-project-provisioning.md), [glossary](../GLOSSARY.md), and [ADRs](adr/).

Repository boundary: never modify the existing Runway/Atlas/Central checkouts or their configuration (`~/projects/exp/fc-bench`, `~/projects/exp/runway`), or Suite. Integrate through adapters in their owning repositories when separately authorized.

Control API, fixed shared identities and parallel Phase B/C ownership: [decision 0003](adr/0003-control-app-foundation.md). The Node test suite requires the control bench running.

## Tern (TURN) and public development call

Build pinned native dependencies without sudo (logs/builds stay in `.dev/`):

```bash
./scripts/build-coturn.sh >.dev/build-coturn.log 2>&1
./scripts/dev.sh stop
./scripts/dev.sh start --public
cat .dev/public-url
```

Open the printed HTTPS URL from two browsers, use the same room and different subjects, Join, Camera and Mic. Direct media targets **103.48.90.246 UDP 50000 + home Worker index** (50000–50002 with the default three Workers on this four-core host). Append `?ice=relay&turn=udp` or `?ice=relay&turn=tcp` to force TURN. TLS uses `turn=tls` but the generated self-signed certificate is not suitable for ordinary browser trust. The tunnel carries demo/signaling only; media still needs reachable inbound ports. This is a public synthetic demo with open alpha admission: anyone knowing its URL can request a demo grant. Use synthetic media and stop it when finished.

`./scripts/dev.sh start` keeps the loopback media profile and starts stock TURN and its expiry supervisor if built. SDK clients can use `new Call({iceTransportPolicy:'relay', turnTransport:'udp'})`; iceServers arrive only in authenticated join responses. Diagnostics: `await window.finch.selectedCandidates()` and `await window.finch.inboundStats()`.
Media lifecycle, opt-in recovery and renewal: [SDK lifecycle](specs/stability-sdk-lifecycle.md).

Additional environment configuration: `PUBLIC_IP` (103.48.90.246), `TURN_LISTEN_IP` (172.16.0.2 public / 127.0.0.1 local), `TURN_PORT` (3478 UDP/TCP), `TURN_TLS_PORT` (5349 TLS), `TURN_CLI_PORT` (5766 loopback), `TURN_MIN_PORT`/`TURN_MAX_PORT` (20000/32000 UDP relay), `TURN_URLS` (comma-separated URLs), `PUBLIC_ORIGIN` (`https://host[:port]` of a host's own HTTPS front end that proxies to `DEMO_PORT`; skips the tunnel), `TURN_CERT_FILE`/`TURN_KEY_FILE` (CA-issued TLS certificate instead of the self-signed one), `TURN_ALLOWED_PEER_IPS` (comma-separated relay peers; defaults to `PUBLIC_IP`), `TURN_HEALTH_URL` (a separate Tern host's health endpoint; the gateway then starts no local coturn and needs that host's secret in `TURN_SECRET_FILE`, see `scripts/turn-host.sh` and [ADR 0035](adr/0035-remote-tern-health.md)), `CLOUDFLARED_BIN` (installed executable or detected T3 tool), `TUNNEL_METRICS_PORT` (7890 loopback), `BUILD_JOBS` (4). Media bind/announced IP overrides below still apply. The local TURN defaults allow 12 allocations per credential and 12,000 in total across the 12,001 UDP relay ports. A smaller configured relay range reduces the total allocation budget. Update public inbound NAT and firewall rules for the configured listener and relay ports. All secrets, keys and generated configuration remain ignored under `.dev/`; TURN secret/key/config are mode 0600. Logs/PIDs also include `turn` and `tunnel`.

See [TURN and public development](adr/0002-turn-public.md) for peer restrictions, certificate trust and reachability qualification.

## Isolated local pilot

Use `.dev/control-bench/env/bin/python scripts/setup-suite-pilot.py` to provision the owned pilot from the verified adapter snapshot, then use `scripts/suite-pilot.sh start|stop|status`. The pilot runs with `FLOCK_RECORDING_REALM=pilot` (isolating recording DB rows from local `.dev` calls sharing `control.localhost`) and consumes packed SDK assets. Refresh an already installed dependency tree inside the owned snapshot with:

```bash
yarn build
cp -a packages/core/dist/. .dev/suite-pilot/source/node_modules/@finch/core/dist/
cp -a packages/vue/dist/. .dev/suite-pilot/source/node_modules/@finch/vue/dist/
npm --prefix .dev/suite-pilot/source/frontend run build
python3 scripts/check-suite-pilot-assets.py
```

Pilot proxy and operational script invariants:

- **Pilot share proxy (`scripts/pilot-share-proxy.ts`)**: Rejects Frappe legacy `cmd` selectors in query strings, JSON bodies, and URL-encoded forms (and refuses multipart bodies with HTTP `415`) before proxy routing so allowed endpoints cannot invoke arbitrary Frappe RPCs; keys rate limits from Cloudflare's `cf-connecting-ip` (stripping `Forwarded` / `X-Forwarded-For`) or a shared local loopback bucket. Never probe a pilot while the public share tunnel may be active.
- **Asset & account tooling**: `scripts/pilot_assets.py` verifies source/build timestamps under a snapshot check so concurrent builds never publish mismatched asset pairs. `scripts/setup-suite-team-accounts.py` saves generated credentials before creating Suite user records so interrupted runs remain recoverable.
- **Operational checks**: `scripts/check-ports.mjs` keeps endpoint listeners bound to detect endpoint-vs-relay overlap while probing relay ports individually so testing 12,001 UDP ports never hits `EMFILE`. `scripts/control-readiness.py` counts Gunicorn serving workers (`>= 2`) under `/proc/<pid>/task/<pid>/children` rather than master PID age because graceful `SIGHUP` reload retains the master process.
- **Cleanup invariants**: `benchmark_cleanup.py` chunks `DELETE ... LIMIT 5000` inside one uncommitted transaction so project deletion stays atomic without oversized single statements. `node_fixture_cleanup.py` verifies live ownership via `owner.pid` and refuses to delete a directory whose `Project` is absent if any owned table still holds orphaned project rows. `tests/fixtures/node-control.ts` resolves physical `realpathSync` custody paths to match Control's server-side checks.

## Browser & native test harness invariants

- **Progress & stats epochs (`tests/browser/progress.ts`)**: Poll only the expected recovery transition—never wrap unaffected-path progression assertions in retry loops. Receive stats epochs advance when `setLocalDescription` commits an `answer` (`observeReceiveEpochs`), `sampleInbound` waits at most `1,500 ms` inside a single settled epoch across both Chromium receiver stats and Firefox PeerConnection stats (gating Firefox's first-audio warmup only when audio receivers are expected), and positive progression in the new native epoch (or `requestVideoFrameCallback` / `MediaStreamTrackProcessor` decoded frames when elements are scrolled or compositor-delayed, or distinct progress timestamps on Firefox audio counter resets) proves delivery.
- **Speaker latency, demand & metering**: Speaker-switch timing reads only the measured receiver per poll (`40 Hz` multi-receiver stats polling perturbs load) or observes decoded audio RMS. `VideoDemand` sorts SSRC reports canonically and verifies real decoded FPS instead of browser-dependent `T2` metadata. `metering.spec.ts` mutes senders intentionally during boundary quiescence (`METER_QUIET_MS`) and waits for accepted watermark timestamps on both boundaries.
- **Native Worker & browser isolation**: `tests/audio-level-window.test.ts` paces RTP packets from a dedicated Node `worker_thread` and synchronizes via `worker.dump()` so event-loop blocks do not starve packet transmission. `tests/fixtures/supervisor-process.ts` scans `/proc/self/task/<tid>/children` across worker threads. `tests/integration.test.ts` never force-retires retained owner generations to reuse a fixture; `seamless-renewal.spec.ts` launches all browsers before issuing short-lived initial grants, and `renewal-ab.py` / `low-fps-layers.py` / `central-local-flow.py` preserve undrained SQLite metering spools with owning credentials. Shared-host scripts (`scale-admission.py`, `scale-batch-5-clean-remote.py`, `prepare_crosshost.py`) kill only explicitly owned PIDs/directories and read results before cleanup. External browser engine workarounds live in the test harness (`group-mixed.spec.ts` separate source Chromium for WebAudio limits, `daily-features.spec.ts` `bringToFront()` for Firefox `enumerateDevices`, `low-fps-layers.spec.ts` canvas capture cadence for Gecko, `video-health.spec.ts` coturn protocol log for Firefox 486 visibility, `check-recording.ts` 1 px visible canvas for Gecko `captureStream`, and `check-suite-pilot.ts` `172.16.0.2` hairpinning / `prflx` allowance).
