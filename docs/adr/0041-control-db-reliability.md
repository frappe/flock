# Control database contention retries whole requests within bounded lock waits

Control's WSGI requests are pure database transactions, so a transient InnoDB deadlock or lock timeout can roll back and replay the whole request. The boundary now retries those errors up to three times on internal routes and sets a 5 s `innodb_lock_wait_timeout`, so a lock wait surfaces as retryable `1205` instead of outliving Gunicorn's restored 30 s timeout.

Unassigned intents are revoked inside the moderation transaction and fenced by `activate`, so an already-revoked intent cannot block a receipt.

During a rolling deploy old workers can still write Outbox rows before reload completes. Scoped `pending` keeps the indexed `session_id` query and also reads undelivered rows whose `session_id` is null, matching them by payload session or default room as before; both paths use the same compound index.

Recording GC now backs off per row from 30 s doubling to an hour instead of quarantining after a 25 s filesystem hiccup. User-requested deletes are never quarantined, so their media is always eventually removed, while only non-deleted rows stop retrying at the failure limit.

The gateway repeats `recording-verify` once when Control is unavailable, because any error there closes the recorder and the check changes nothing. `recording-attach` is not repeated: a second attach after a lost reply is fenced.

## Consequences

A deadlock replay repeats the request's database work only: responses are committed once, and effects outside the transaction stay outside the retryable routes. A request that keeps contending still fails closed with `control_unavailable` instead of retrying without bound. A deleted recording may keep retrying with growing gaps, and monitoring reports its GC failures rather than hiding it behind a quarantine.
