# Enforce a strict InnoDB lock hierarchy under READ COMMITTED

Control's WSGI request boundary and background workers run contended transactions across rooms, sessions, grants, moderation outboxes, webhook delivery, metering, and media processing. To avoid InnoDB deadlocks, gap locks, and MariaDB `1020` ("Record has changed since last read") errors without coarse global serialization, all Control database transactions follow a strict lock order under `READ COMMITTED`.

## Isolation and pre-dispatch snapshots

- `flock_control.api:application` sets `READ COMMITTED` and `innodb_lock_wait_timeout = 5`, then calls `frappe.db.rollback()` before dispatching any handler. Cold `frappe.connect()` can run metadata or timezone reads under MariaDB's default `REPEATABLE READ`, and `SET SESSION TRANSACTION ISOLATION LEVEL` only takes effect on the next transaction; discarding the bootstrap snapshot prevents `REPEATABLE READ` gap locks and MariaDB `1020` failures on contended `Room` locks. Tests exercising `api.application` concurrency mirror this profile.
- `provisioning.py` runs outside the WSGI boundary under `REPEATABLE READ`; immediately after acquiring its `GET_LOCK` advisory lock, it calls `frappe.db.rollback()` so the connection discards any pre-lock MVCC snapshot before reading provisioning rows.
- Concurrent process bootstrap (`get_encryption_key()`) serializes on a cross-process `filelock` and reloads `site_config.json` into `frappe.local.conf` before Frappe generates a key, preventing fresh workers with stale snapshots from overwriting `site_config.json` and corrupting webhook secret decryption.

## Lock ordering

- **Authority lifecycle and moderation (`[Project ->] Room -> Session -> Grant / Connection Intent`)**: `consume()`, `admit()`, `lease()`, `activate()`, and `moderate()` lock `Room` first (when Room-scoped) and then `Session` before locking `Grant` or `Connection Intent` rows, avoiding `Project`-wide locks unless an explicit `expected_resource_version` was requested (`execute()`) or the project configures a project-wide concurrent connection / TURN allocation cap (in which case `Project` is locked strictly *before* `Room`, matching `execute()`'s lock order). In `admit()`, the `Room` lock is held across `execute_fast()` through commit and policy checks are re-verified inside the operation fence.
- **Webhook delivery and departure observation (`Room -> Session -> Webhook Event`)**: `webhooks.claim()` collects expired intents (`reconcile_candidates(webhooks=True)`), cursor-paginated `has_waiting=1` rooms, cursor-paginated `ending` sessions, and cursor-paginated empty `active` sessions ([0079](0079-end-empty-sessions.md)), then acquires `Room` locks across all four in a single ascending `Room.name` order before sweeping budget alerts and selecting `Webhook Event` rows (`FOR UPDATE SKIP LOCKED`). Standalone `enforcement.reconcile()` also locks `Room` rows in ascending `Room.name` order. `webhooks.participant()` reads `tabRoom` with `FOR UPDATE` so departure webhooks observe roles committed while waiting on `Room`.
- **Execution retirement (`Session`)**: `retire()` locks only `Session` (`Room -> Session` compatible), called after the native router-close barrier.
- **Receipt serialization (`Outbox`)**: `receipt()` and `observe_closure()` lock only the target `Outbox` row (`FOR UPDATE`), allowing concurrent generation receipts without `Project` or `Room` contention.
- **Archival (`Project`)**: `finalized_retention.archive_batch()` holds the `Project` lock while computing generation high waters and moving detail rows so archival cannot race with checkpoint ingestion.
- **Cross-pool processing (`jb_processing_pool('recording') -> jb_capture`)**: `runs.start()` locks `tabSession FOR UPDATE` to serialize `active_scope` registration across distinct pools; starting a video+transcription capture acquires the `recording` pool lock before touching shared `jb_capture` rows, matching recorder RPC lock order.
- **No external HTTP calls under held DB locks**: Database transactions and row locks never span outbound HTTP requests to Control, gateways, or Suite adapters.

## Contention-safe SQL patterns

- **Upsert instead of insert-then-lock**: Creating rows on hot keys (`tabRoom`, `tabWebhook Stream`, `jb_processing_pool`) uses `INSERT ... ON DUPLICATE KEY UPDATE name=name` followed by `SELECT ... FOR UPDATE`, avoiding the simultaneous S-to-X duplicate-key deadlock caused by `INSERT IGNORE` + `FOR UPDATE`.
- **Keyed worker pruning**: `_prune_workers()` selects stale `jb_transcription_worker` IDs in a non-locking read and deletes by primary key (`id`), avoiding locking scans across live workers' heartbeat rows on an unindexed `seen` column.
- **Scoped link-check opt-out**: `operations.insert()` keeps Frappe Link validation enabled by default (`ignore_links=False`); `execute()` (which locks `Project FOR UPDATE`) and authority grant/intent hot paths (which validate `Project` via `backend()` — `Project` rows are never deleted — and lock `Room`/`Session`/`Grant` in the same transaction) opt into `ignore_links=True`.

We rejected serializing all mutations on `Project` (which throttles independent rooms and webhook delivery) and retrying non-idempotent routes automatically after partial external side effects.

## Consequences

Every handler adding new multi-table queries must acquire locks in `Room -> Session -> Grant / Intent`, `Project -> metering tables`, or `recording pool -> jb_capture` order before touching `Outbox` or `Webhook Event`. Tests in `test_admit_concurrency.py` and `test_join_concurrency.py` pin the `READ COMMITTED` transaction boundary.
