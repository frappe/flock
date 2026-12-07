---
status: accepted
---

# Choose one shared stage for large rooms

Above a configurable participant threshold (default about 25), choose a versioned, epoch-gated 16-camera Shared Stage using active speakers, moderator spotlight, and aggregated participant pin popularity, preserving slots per capacity while personal pins (up to 49) and scoped recorder demand sit on top of the shared budget. Deliver screens eagerly outside stage slots, select the three loudest microphones independently, and record the shared stage through scoped demand. One common selection bounds destination-shard representation growth and selection churn while per-receiver bandwidth stays the same.

## Slot stability, versions, and spotlight delivery

- **Slot projection**: `SharedStage` ranks desired camera candidates from moderator spotlight, active speakers, and pin popularity (`PublisherDemand`), promoting the optional lead (moderator spotlight, else automatic top speaker) to slot 0, preserving existing members' slot order across updates, filling open vacancies without reshuffling on joins, and evicting only the tail on overflow.
- **Epoch vs. version**: `epoch` advances whenever the desired ranking changes; `version` advances only when the projected slot array changes. Leaving stage mode preserves the last `version` and flips only `active: false`. Clients reject stale updates where `epoch < current.epoch` or `epoch === current.epoch && version <= current.version`.
- **Spotlight outbox barrier**: Moderator `spotlight` overrides the automatic speaker spotlight via the ordinary moderation outbox; any receipt (including a `'stage'` generation receipt) retires the row because spotlight updates carry no per-assignment media-close barrier.
