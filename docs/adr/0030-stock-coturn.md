# Supervise stock coturn and meter SFU egress

Use unmodified coturn 4.19.2 with an independent per-generation scanner and owner (`scripts/turn-session-supervisor.py`) to cancel allocations at their immutable REST expiry and restart fail closed on supervision loss, since a cached key can sustain stock refresh past expiry. Keep direct joins and renewals available during relay loss, preserve current ICE on such renewals, and surface relay status and generation for alerts. Meter one cumulative SFU egress series per established transport across direct and relay paths, preserving legacy byte legs and the existing Central aggregate.

## Supervisor parameters, credential atomicity, and clock margin

- **Scan/close bounds**: `SCAN_INTERVAL = 50 ms`, `SCAN_TIMEOUT = 200 ms`, `CLOSE_TIMEOUT = 150 ms`, and `MAX_LIST_BYTES = 16 MiB` (sized for the 12,000-allocation pool). `parse_listing()` fails closed unless rows are sequential with distinct session IDs and match coturn's trailing unfiltered count; `configure-turn.mjs` sets coturn's CLI quota to `totalQuota + 64` rows so full listings never truncate.
- **Process model and heartbeat ordering**: The outer owner launches coturn and the scanner with `PR_SET_PDEATHSIG = SIGKILL` + `getppid()` check (so `SIGKILL` on the supervisor kills both children immediately) and keeps restart policy outside generation state so owner loss also triggers cleanup. The supervisor validates all queued heartbeats in send order before checking local expiry, refuses to extend deadlines on equal clock ticks (`<=`), and tolerates `/proc/uptime`'s 10 ms centisecond floor in `packages/server/src/turn.ts` (`heartbeat <= now + 9 && now + 10 < deadline`).
- **Atomic credential writes**: `turn-config.mjs` writes `turn-cli-password` and `turnserver.conf` via mode `0600` `O_CREAT|O_EXCL` `.tmp` files atomically renamed onto their target paths (`writePrivate`) so symlinks or loose inodes never expose credentials.

## Consequences

Budget `(receive PeerConnections + 1 send + 1 restart overlap) × advertised TURN URLs` per credential plus an aggregate reserve and enough relay ports. The healthy local wire bound is 500 ms past expiry and stall shutdown dispatch is bounded at 2,550 ms under the specified scheduler and clock assumptions. Size hosts so the owner and scanner keep their deadlines and alert on every unplanned relay restart or current unavailability.
