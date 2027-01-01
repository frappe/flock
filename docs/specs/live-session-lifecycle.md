# Room and live-session contract

Backend-authenticated JSON POST routes on the existing gateway:

| Route | Request | Result |
| --- | --- | --- |
| `/v1/sessions/ensure` | `room, operation_id`, optional `e2ee_required` | `project, room, session, incarnation, status: active` |
| `/v1/sessions/get` | `room`, optional `retire_idle` | selected session and current status, or null if Room has no session |
| `/v1/sessions/end` | `room, session, operation_id` | selected identity, accepted flag, status and frozen enforcement targets |

`get` returns 404 for an absent Room. Ensure opens a new durable Room if absent. It returns the existing active session, refuses an ending session without stop proof (`session_ending`), or creates the next incarnation after proof. End never permanently closes a Room; existing moderation `end_room` still does. Room bans survive all incarnations.

Media E2EE is deferred. `/v1/sessions/ensure` and `/v1/grants` reject `e2ee_required: true` with HTTP 422 and `e2ee_unsupported` before any allocation or event. Omit the flag or send `false` for ordinary requests. A non-boolean flag returns `invalid_request`. Media admission and renewal reject persisted sessions that require E2EE. [Decision 0031](../adr/0031-e2ee-deferred.md)

Save operation IDs before requests. Same project/id/canonical payload returns the original historical outcome even after end or successor creation; changed payload rejects `operation_conflict`. Query existing authenticated `/v1/operations/:id` for lost replies. A replay is not a new observation: use get to observe current state. Do not treat an old ensure/issue receipt as a fresh authorization callback. Failed transactions roll back operation/outbox and lifecycle together.

End's accepted result can remain `ending`. Neither that result nor an enforcement receipt alone authorizes a successor. Get/ensure evaluate every old Execution Assignment: retired after native router close, or lease expired plus five seconds. No assignment means no native allocation was authorized. Authority issuance/consumption/activation and lease renewal reject an ending/ended or superseded session. Unknown state/proof stays unavailable. The local expiry proof has the limitations of [0007](../adr/0007-local-lease-takeover.md); it does not qualify remote hosts or clock manipulation.

An empty session ends by itself and emits `room_ended`. [Decision 0079](../adr/0079-end-empty-sessions.md)
A session is empty when no Execution Assignment is live (each is retired, or its
lease expired more than five seconds ago) and no unexpired grant is unspent.
Webhook housekeeping looks for empty sessions about once a second in every
Project, with or without a webhook. It records when it first saw one empty in
`Session.idle_since` and ends it if it is still empty 75 seconds later. Ensuring
the session, issuing a grant or starting an Execution Assignment clears the mark,
so the 75 seconds start again.

| What happened | `room_ended` follows after about |
| --- | --- |
| The last participant left, was removed or closed the page | 76 seconds |
| The last participant lost their connection | 75 seconds held for resume, then 76 seconds |
| The gateway or Media Node stopped without retiring its work | up to 65 seconds for the lease, then 76 seconds |
| The session was ensured and no grant was issued | 76 seconds |
| A grant was issued and never used | the rest of its lifetime (at most 300 seconds), then 76 seconds |

The sweep holds the Room and Session locks and checks again before it ends
anything. An admission racing it either keeps the session or gets `session_ended`.
Connections that a crashed gateway never released are closed when the 75 seconds
start, so their `participant_left` events come 75 seconds before `room_ended`. The sweep runs in the
gateway's webhook loop (modes `all` and `api`), so nothing ends while that gateway
or Control is down. A call cut off by the outage still gets its 75 seconds after
the gateway returns.

An application can still pass `retire_idle: true` on get. It is no longer needed
for cleanup and keeps its own rule.
Control holds the Room and Session locks while checking retirement or expiry
of every assignment and a 60-second grace period after the newest grant expires.
For a session that never issued a grant, the grace begins at creation.
Renewed and unspent grants extend the grace period. An admission racing this
check either extends that period or sees the ended incarnation.

Grant issuance `/v1/grants` accepts selected `session` and `incarnation` and returns both beside token/project/room/protocol. Incarnation is a JSON integer from 1 through 2147483647 (the existing signed database Int bound), not an opaque lease generation. Explicit supplied values must match. SDK `JoinGrant` and `SessionIdentity` are immutable typed records, also exported by React/Vue bindings. Pass the complete grant into join. Automatic renew/reconnect callbacks must return fresh one-use grants for exactly that session/incarnation; mismatch becomes terminal `scope_mismatch`, using the existing recovery engine. Leaving while a callback is pending cancels that activation.

For existing protocol-1 consumers, unbound issuance and join are restricted to incarnation 1. A current gateway returns authoritative session identity in its join response and the SDK pins it; missing identity on a later callback rejects. New explicitly bound SDK joins reject old/mixed gateways that omit or change identity. After incarnation 1, missing selection fails `session_required`; there is no fallback to room-derived incarnation 1. Use a coherent packed SDK/gateway/control release for the lifecycle interface.

Gateway privately resolves the opaque grant's saved identity before placement, then admits transactionally against that session's assignment. Participant counts remain observations. Placement, deadlines, moderation targets and meter connection attribution retain the authoritative session; late historical meter evidence remains attributed to the old session. Participant removal/spotlight require explicit session after incarnation 1; durable bans/end_room keep Room semantics. Retained old moderation operations replay their historical targets, and explicit stale selection rejects.

No destructive migration/backfill is needed. Existing incarnation-1 Session rows are selected under the Room lock without changing identity or history. `control-bench.sh migrate` adds `Session.idle_since` and the lookup indexes. Contradictory multiple active/ending rows, unknown statuses and exhausted incarnation bounds fail closed; operators must investigate rather than silently relabeling data. Provisioning and Suite integration are separate batches.

## Endpoint departure and removal for the Suite pilot

Backend-authenticated `/v1/moderation` additionally accepts `kind=close_endpoint`,
with explicit current `session`, `room`, `subject`, `endpoint` and stable
`operation_id`. It durably closes that endpoint within the selected session and
revokes all its connection intents, including already-released history. Old
unused grants, inspection, admission, activation and renewal are fenced. A closed
endpoint never reopens; an explicitly authorized new endpoint may join the same
active session after enforcement proof.

`remove_participant` now closes every previously issued endpoint for that subject
in the selected session before returning acceptance. It still does not ban:
fresh backend authorization can select a new endpoint. The Suite adapter removes
membership first and requires host readmission before doing so. Room-wide bans
and end semantics remain distinct.

`Endpoint Closure` is an additive authority DocType, keyed by the digest of
project/session/subject/endpoint. Migrate the owned control site before using
this coherent gateway/control version. Receipts with no native targets can be
completed from the durable fence; recorded retired assignments provide local
stop proof under the existing retirement/lease assumptions. Connection release,
missing sockets or an unknown execution generation are never sufficient proof.

The gateway registers pending attachments before sending admit, so an admit
response held after commit cannot install a peer after closure is acknowledged.
If a stopped prior session incarnation still has signaling cleanup in flight,
joins return `room_busy` before calling `consume` / `admit` so the successor's
single-use grant is not consumed prematurely; if the allocated shard router
closes asynchronously before commit, join rejects with `retry_required`.
It also drains accepted socket requests and closes late native results before
its barrier/receipt. Duplicate grant admissions still reach the existing
single-use transaction and preserve replay/backpressure semantics. Ordinary
gateway reconciliation is scoped to its observed sessions rather than scanning
unrelated rooms. Historical closure/operation identities remain retained; this
slice does not introduce an archival policy or claim distributed clock safety.
