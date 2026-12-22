# Ordinary group rooms

The gateway admits up to 1,000 Participant Connections per room by default.
`FLOCK_ROOM_PARTICIPANT_LIMIT` accepts integers from 2 to 1,000 and is forwarded
by `scripts/dev.sh start`. Invalid values stop startup before resources open.
The programmatic `testParticipantLimit` override remains available to fixtures.
An authenticated overflow join receives `room_full`. The room-capacity error
includes the configured maximum.
Admission overload can still return `room_busy`, which callers retry with jitter.

`FLOCK_ROOM_WORKER_PARTICIPANT_LIMIT` defaults to 200 reservations and live
connections per Worker. A room can use multiple Workers, with demand-owned
pipes carrying media between them. With the default Worker limit, a deployment
needs capacity on at least five healthy Workers to admit all 1,000 participants.

[ADR 0032](../adr/0032-load-aware-worker-placement.md) extends
[ADR 0010](../adr/0010-same-host-execution-shards.md). A new room starts on the
healthy Worker below its participant cap with the fewest active video Consumers,
including pipe Consumers. Participant count breaks ties. Subsequent joins stay on
the room's eligible home unless it is busy. They then prefer the eligible
non-busy Worker already hosting a Router for the room with the least video load,
or open a Router on the least-loaded eligible non-busy Worker. If every eligible
Worker is busy, joins prefer the existing home and use participant counts when
opening a Router. Existing connections stay on their assigned Workers.

`FLOCK_WORKER_BUSY_CPU_PERCENT` defaults to 70 and accepts numbers greater
than 0 and at most 100. The gateway samples each Worker's resource usage every
250 ms and smooths its CPU rate as a percentage of one core. A Worker becomes
busy above the threshold and recovers below 90% of that threshold (63% of one
core at the default). `scripts/dev.sh start` forwards the setting.

`FLOCK_ADMISSION_CONCURRENCY` defaults to `8` (integers `1`–`32`) and bounds concurrent `consume` / placement / `admit` transactions per room with a `750 ms` queue-wait budget before returning `room_busy` ([ADR 0043](../adr/0043-large-room-admission-and-roster.md)). Bulk connection release calls during room teardown serialize in the background so they cannot starve live admissions.

Each receiver hears up to three selected microphones (all other microphones
when three or fewer exist, including below-threshold quiet mics once active), requests up to 16 visible cameras by default (with `initialReceiverDemand` committed on join when supplied, and immediate upshifts / `3 s` cancellable downshifts aggregated in `PublisherDemand`), and receives screenshares independently of its camera demand. Rooms of 25 or fewer
retain independent receiver selections under the default shared-stage threshold and coalesce roster deltas only above `sharedStageThreshold` (`rosterSummary` over `FLOCK_ROSTER_COALESCE_MS`, default `200 ms`).
Audio selection runs room-wide at `200 ms` cadence (`0 ms` hold / `3 dB` margin / `300 ms` freshness through 25 participants, plus immediate self-exclusion fast path in ordinary rooms; `200 ms` hold / `6 dB` / `800 ms` freshness above 25 participants; see [ADR 0044](../adr/0044-audio-selection-and-warm-consumers.md)).

The managed TURN defaults budget 12 allocations per credential and 12,000 total.
The default UDP relay range is 20000–32000, below Linux’s default ephemeral
range starting at 32768. A smaller configured range can reduce
the concurrent relay allocation budget.

## Gateway join pacing

`FLOCK_ADMISSION_PER_SECOND` accepts 0–1000. Zero disables pacing by default. A positive value spaces join starts across all rooms on one gateway, after per-room admission and before grant inspection. At 40, starts are at least 25 ms apart. When gateway event-loop p99 exceeds 100 ms the spacing doubles. A delayed timer starts at most one join before waiting again. This signal does not measure NIC congestion.

The per-room lane and gateway queue share the existing 750 ms wait budget. A join that cannot start in time receives `room_busy` and can retry with the same proof. Health reports cumulative pacing counters in `admission.delayed` and `admission.expired`. A delayed request can subsequently expire. These counters exclude per-room lane timeouts.

## Opus packet duration

`FLOCK_OPUS_PTIME_MS` accepts 40 (default) or 60. The gateway advertises the preference through the Opus router capability. Updated Finch clients use that preference when publishing microphones with an optional caller ceiling of `audioPtime` of 20, 40 or 60. Missing preferences fall back to 40. Verify browser packet rates before relying on savings.

The default gateway keeps 460 ms observer windows staggered by 230 ms. A 60 ms gateway uses 700 ms windows staggered by 350 ms for all clients. The SDK caps packet duration at the advertised preference so speakers remain detectable. See ADR 0057 for latency and loss tradeoffs.

At 60 ms, retain measured speakers for 450 ms in rooms of up to 25 people and 1,050 ms in larger rooms. This accommodates the 350 ms stagger and delayed reports. Default gateways retain the 300 and 800 ms limits.

For a simultaneous reconnect, budget at least twice the expected reconnect count divided by the recovery window in seconds to allow for the overload slowdown. For 1,500 clients in 60 seconds that gives a lower bound of 50 starts per second before retries and other traffic. Validate recovery separately from steady-state capacity. Shutdown cancels pending admissions and disconnected clients release their slots.

Initial joins have a three-second SDK budget. At 40 starts per second, at most about 120 simultaneous callers can start in that window, or 60 during overload. Allow additional headroom for network and grant latency. Stage arrivals or leave pacing disabled when the expected burst exceeds that capacity.
