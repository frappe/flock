# Bound concurrent per-room admission and coalesce large-room rosters

Serializing every join per room behind one slow Control `admit` transaction exhausted the 3-second join budget during bursts, while broadcasting individual `rosterDelta` frames and eager full-page walks during a join storm overloaded WebSocket buffers and client event loops.

## Bounded per-room admission lanes and teardown

- **Admission lanes (`FLOCK_ADMISSION_CONCURRENCY`)**: Each room allows up to `admissionConcurrency` concurrent `consume` / placement / `admit` transactions (default `8`, valid `1`–`32`; `1` is the minimum bound used to test serialized waiting).
- **Queue wait vs. commit budget**: Waiting for a lane permit is bounded at `750 ms` (`room_busy`). Once a join enters the lane, it is never aborted on a timer and runs to its unambiguous commit outcome so single-use grants are not left in an ambiguous state.
- **Full-room replacement lane and draining incarnations**: When a room is at `participantLimit`, the reservation cap leaves one validation lane open so an authenticated attachment replacement can still prove identity before native capacity is checked. While a stopped native owner still has signaling cleanup in flight for that scope, incoming joins return `room_busy` before calling `consume` / `admit` so the successor's grant is not burned. If a shard router closes asynchronously (such as worker death during a barrier) after `admit`, `join` rejects with `retry_required` instead of reallocating mid-join.
- **Synchronous room state invariants**: Checking `rooms.get`, inserting a fresh `Room`, incrementing `room.inflight`, checking `room.peers.size >= participantLimit`, adding `peer` to `room.peers`, and tearing down an empty room (`teardownEmptyRoom` when `!room.peers.size && room.inflight === 0`) all execute without intervening `await` points so concurrent joins converge on one `Room` and cannot over-admit.
- **Bounded cleanup**: `release-connection` notifications during room teardown or failure are serialized through a single `connectionReleases` queue chain owned by shutdown cleanup, leaving Control capacity available for live admissions and renewals.

## Large-room roster coalescing and slow-consumer cutoff

- **Server coalescing (`rosterSummary`)**: At or below `sharedStageThreshold` (default `25`), the gateway broadcasts individual `rosterDelta` frames immediately. Above that threshold, it batches changes over `rosterCoalesceMs` (default `200 ms`, valid `1`–`1000`) into `rosterSummary` frames carrying `{cursor, count, recent: recent.slice(-32)}`.
- **Paged snapshot/cursor isolation**: `Roster` maintains room-local bounded delta history; a stale cursor forces a full `rosterSnapshot` (`roster_reset`) rather than partial replay. Each socket holds at most one short-lived snapshot cursor (`rosterSnapshot`), and continuation tokens never cross sockets.
- **Client storm convergence**: On join, if `memberCount <= 64`, `Call` walks the single-page snapshot eagerly. In larger rooms, it seeds `rosterCount`, consumes `rosterSummary` recents while coalescing `onParticipants` array emissions (100 ms trailing window bursting), and schedules a 1-second quiescence-gated resync that runs at most one full snapshot walk plus delta catch-up per cycle instead of continuously pumping pages during an active storm. `participants()` reconciles any known cursor gap before yielding.
- **Signaling backpressure**: `sendFrame` never buffers more than `256 KiB` (`ws.bufferedAmount`) or `65` pending messages (`4008 slow_consumer`, scheduled `terminate()` after `1 s`). Close code `4008` explicitly bypasses [ADR 0033](0033-resumable-participant-signaling.md) signaling recovery so a slow client reconnects with fresh authority and a new roster snapshot.

We rejected unbounded concurrent `admit` calls per room (which stampede `Room` locks in Control) and forcing `Call` to walk paginated snapshots inside every join's 3-second budget during a 1,000-participant burst.

## Consequences

New join storms stay within Control's lock concurrency budget while preserving exact `participantLimit` and single-use grant invariants. Clients in large rooms see prompt `rosterCount` updates, trailing-coalesced UI lists, and full convergence within ~1 second after join bursts settle.
