# Bound audio selection cadence and keep warm local receivers

Running a room-wide top-3 speaker recalculation on every native audio-level report across all shards stalls the gateway event loop in large rooms, while closing deselected local audio Consumers forces WebRTC receive SDP renegotiations that reset Firefox `inbound-rtp` counters and delay speaker switching.

## Audio selection cadence and freshness

- **Cadence vs. fast path**: Native worker volume reports only update level history. Room-wide speaker selection (`reconcileAudio`) and Shared Stage recomputation run on a fixed 200 ms room interval. When the room's leading speaker set (`audioLead`, up to 3) changes, the gateway reconciles immediately and schedules a follow-up check after 210 ms to resolve large-room challenger holds. In ordinary rooms (`<= 25` participants), receivers also reconcile immediately when a volume report arrives because excluding self can cross the 3 dB margin without changing the global top three.
- **Expectation-before-closure ordering**: `reconcileAudio` commits each receiver's updated `room.audioSlots` before pausing or closing deselected Consumers or sending `receiverPolicy`, so in-flight `consume` / `resume` callbacks and pause error handlers immediately observe deselection.
- **Silent/delayed observation semantics and margin retention**: A delayed native audio-level callback or native silence (which also covers insufficient packet confidence) is treated as unknown rather than positive evidence that every speaker stopped. `AudioSelection` tracks `epoch` and `observedAt` per shard so asynchronous `AudioLevelObserver` reports on one shard cannot clobber challenger hold progress or prematurely expire speakers on another shard. `AudioSelection.fresh()` bounds retention by comparing each level against its shard's latest `observedAt` timestamp within `freshnessMs` (`300 ms` ordinary, `800 ms` large) and wall time within `Math.max(800 ms, freshnessMs)`. A challenger must be observed in its shard's current `epoch` and exceed the weakest incumbent by the margin (`3 dB` ordinary with `0 ms` hold; `6 dB` large with `200 ms` challenger hold), so a single omitted incumbent report retains its slot until freshness expires.
- **Quiet microphones within 3 slots**: When a receiver has three or fewer other audio sources in the room, all of them are selected immediately once present (`all.length <= 3`) without waiting for above-threshold speech levels.

## Warm local audio receivers and deterministic retirement

- **Warm local muting**: When a local audio Consumer (`!c.appData.remote`) is deselected by policy, the server pauses the Consumer and keeps it open while `Call` mutes `consumer.track.enabled = false` instead of closing it (video Consumers are still closed). Because the SFU gates RTP, avoiding receive SDP renegotiation prevents Firefox from resetting unrelated `inbound-rtp` stats and allows instant speaker reuse.
- **Server-ordered eviction before replacement**: Cross-shard piped audio Consumers (`c.appData.remote`) and warm-slot evictions when all 3 local slots are full close on the server and emit `receiverEvicted`. In `reconcileAudio`, the server emits `receiverPolicy` (`selected: true`) for newly selected speakers before emitting `receiverEvicted` for deselected speakers so `Call` already tracks pending replacement audio subscriptions in `pendingSubscriptions`, and `refreshOrigins` marks in-place replacements with `replacing: true`.
- **Deterministic retirement**: `Call.retireAudio` mutes `consumer.track.enabled = false` immediately and waits on any in-flight replacement audio subscription promise(s) (with a 1,500 ms hard ceiling) before calling `consumer.close()`, closing immediately when no replacement audio subscription is pending or expected. On teardown, `producerClosed`, or audio-transport replacement, `closeRetiredAudio` closes retired Consumers immediately.

We rejected per-report global fan-out in large rooms and unconditional closing of deselected audio Consumers, which caused Firefox false stall detections during speaker handoffs.

## Consequences

Event-loop work for speaker selection stays bounded at 5 Hz regardless of room size and shard count, warm local speaker switches happen without SDP renegotiation, and cross-shard evictions wait cleanly on replacement SDP offers without polling timers.
