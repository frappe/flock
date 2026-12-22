---
status: accepted
---

# Defer media E2EE at launch

E2EE rooms are not offered until Flock implements and qualifies media E2EE. Apps do not keep another backend for them. Session ensure and grant routes reject `e2ee_required: true` with HTTP 422 and `e2ee_unsupported` before allocations or events, and both `consume()` and `admit()` enforce persisted `Session.e2ee_required` checks before `execute_fast()` can replay a cached idempotent receipt. Keep the processing refusals in force.

[Decision 0062](0062-app-owned-media-encryption.md) lets an app encrypt media itself, without `e2ee_required`. Flock still offers no encryption of its own.
