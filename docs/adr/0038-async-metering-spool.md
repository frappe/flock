# Metering spool fsyncs run in a worker thread

Every metering sample reaches the gateway event loop before it can be durably spooled, and SQLite `PRAGMA synchronous=FULL` makes each commit wait on an fsync. A slow disk therefore stalled ICE/DTLS sampling and admission for the same event loop, which unpublished participants could not tolerate. The spool now runs in a dedicated `worker_thread`; the gateway calls it by message and keeps a cached health snapshot for admission and `/health`.

Admission fails closed. When the worker is not alive, join and produce return `metering_unavailable` and `/health` reports `degraded`, so traffic is refused rather than admitted with usage that cannot be recorded. Unexpected worker death rejects in-flight calls and sets `spoolAlive=false` at once, then respawns with exponential backoff starting at 1 s and doubling to 15 s. A call past its timeout counts as a hang: the worker is terminated and respawned the same way.

Startup recovery and in-process respawn are deliberately different. When the gateway process starts, the worker opens the SQLite file and runs `recover()`: staged observations are flushed into an isolated `restart_tails` budget (independent of `maxRecords`, leaving the source cursor and pending checkpoints untouched so recovery never fails with `metering_spool_full` at capacity) and every source still marked active is closed as an explicit `gateway_restart` waived tail, because the previous gateway process is gone and nobody can resume those counters. `drainDeferred()` transfers at most `32` (`LIMIT 32`) ordered deferred rows per synchronous FULL commit between network requests to bound main-thread/worker stalls. An in-process respawn keeps the same gateway boot ID and the same live sources, so it reopens the SQLite file without calling `recover()`. Live `active` sources keep their identity, and the next samples continue the existing cursor and checkpoint stream instead of being truncated into a restart tail.

We considered keeping the spool in-process and only batching commits, which still blocks the loop on fsync, and buffering samples in memory during an outage, which abandons custody of billing evidence.

## Consequences

A disk stall or spool crash no longer needs a gateway restart to recover metering. Until the respawn reopens the spool, new admissions are refused and already queued samples stay durable on disk; because an in-process respawn does not close live sources, sampling continues on the same source identities after recovery.
