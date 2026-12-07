---
status: accepted
---

# Quarantine unprovable checkpoints with operator custody

An invalid FIFO head blocks delivery until an explicit, authenticated quarantine transaction records the exact checkpoint identity, bytes, digest, reproduced rejection and zero-charge disposition. Only the accepted prefix can advance, including an exact retry of an authorized quarantine, so a lost response cannot silently discard or alter usage. The narrowly scoped duration-accumulator-reset amendment also requires a known fixed defect and a matching prior accepted high water.

## Validation, custody, and privilege bounds

- `quarantine.authenticate()` reads `fleet-secret` and explicitly rejects the fleet credential even if misprovisioned inside `metering-operators.json`.
- Operator quarantine reproduces rejection by executing real `ledger.accept()` inside a `quarantine_validation` savepoint under the held `Project` lock and unconditionally rolling back that savepoint so no attempted policy writes escape.
- Quarantine is restricted to event-window, liveness, authority-bound, and gated reset-floor codes (`ambiguous_window`, `reversed_window`, `outside_authority`, `unbounded_liveness`, and `counter_reset_requires_generation` when valid `Connection Intent` project/generation ownership matches); spoofed attribution and malformed identities are never waived.
- A quarantined cumulative value acts forever as an exclusion floor (`min(quantity, total - floor_cumulative)`) across later cumulative checkpoints of the same generation so quarantined usage cannot be reconstructed as billable usage.
