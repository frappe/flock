---
status: accepted
---

# Defer media E2EE at launch

Keep E2EE rooms on their existing backend until Flock implements and qualifies media E2EE. Session ensure and grant routes reject `e2ee_required: true` with HTTP 422 and `e2ee_unsupported` before allocations or events, and both `consume()` and `admit()` enforce persisted `Session.e2ee_required` checks before `execute_fast()` can replay a cached idempotent receipt. Keep the processing refusals in force.
