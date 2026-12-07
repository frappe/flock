# ExecutionPool heals a dead Worker without orphaning slots or rooms

Each ExecutionPool slot carries a monotonic epoch. A death or confirmed stall bumps the epoch before recovery starts, so a stale recovery or supervisor restart cannot install a Worker over a newer slot.

Retirement requires stop proof: the owned PID and start time are gone, or that exact child was killed, because a notification alone cannot authorize retiring a live shard.

A channel timeout is only a suspicion. Concurrent timeouts caused by one event-loop pause coalesce into a single confirmation probe, and a Worker is evicted only after that second miss.

The watchdog buffers whole JSON replies and drains them through EVENT_WRITE so backpressure cannot split a frame, then exits 2 and SIGKILLs registered Workers once its outbox passes 4 MiB instead of growing without bound. We considered retrying writes forever and evicting on the first timeout; both trade a brief stall for unbounded memory or a lost room.

## Consequences

Retirement during Control outages is bounded at three attempts per shard, and unresolved entries are swept in the background, so slots respawn under a fresh cohort instead of deadlocking. A gateway stalled past the channel budget is replaced rather than trusted, and a wedged watchdog fails closed, ending media supervision for the affected Worker.
