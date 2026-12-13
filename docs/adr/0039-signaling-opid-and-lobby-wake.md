# Idempotent signaling, lobby wake scoping, and gateway health metrics

Resuming a signaling socket (ADR 0033) could replay a `createTransport`, `produce`, or `consume` that the gateway had already completed, creating duplicate native resources, and moderation could acknowledge a removal while an earlier request on the victim's queue was still running. Lobby guests also polled Control in an O(N²) storm because every guest enter/leave notified every waiter.

The gateway now binds an optional client `opId` to `method + sha256(canonical parameters)` for allowlisted mutating methods, replays the cached final result for 120 s (512-entry, 512 KiB LRU), rejects a reused `opId` with `opid_conflict`, and never caches transient failures. Cached creation results are invalidated when the resource is explicitly closed. Peer cleanup keeps a durable closure state: an enforcement receipt is withheld until the socket's accepted requests drain and the native barrier returns inside a bounded timeout.

`lobbyWake` is sent only to waiting sockets for the same project and room, and only on an explicit admit/deny or approve decision over WebSocket or REST `/v1/rooms/manage`; guest enter/leave and the read-only policy path never wake waiters. Waiting SDK clients rely on `lobbyWake` for immediate admission and fall back to polling `enterLobby` every 3 s. The gateway also supports owner-checked `pauseProducer`/`resumeProducer` RPCs (broadcasting `producerPaused`/`producerResumed` and detaching paused audio from captions/transcription so soft-muted mics do not drift timestamps) and batched `resume` (`{ consumerIds }` up to 64 consumers per RPC).

`/health/ready` fails closed when the media authority is unavailable or no execution Worker is live. `/metrics` exposes the same liveness, active rooms and peers, windowed and lifetime event-loop lag (p99 alarm above 100 ms), metering backlog, and a stuck-native-closure gauge that alarms after 10 s.

## Consequences

Replayed mutations resolve once without duplicate media, moderation cannot acknowledge before the native barrier, lobby waits scale with admitted decisions instead of guest churn, and load balancers can drain a node with zero live Workers. The reply cache is bounded per peer, and a stuck closure remains visible instead of blocking the outbox silently.
