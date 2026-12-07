# Realtime service contract draft

Status: working architecture draft. See the [service spec](spec.md) and [ADRs](../adr/) for agreed decisions. Route names and JSON field names below are proposed implementation details; no API is implemented or published here.

## Public resources

Project scopes every customer resource. Use service-generated opaque IDs; an optional application room reference is unique within a project. Never infer authorization from a caller-supplied project or subject identifier alone.

Room stores persistent policy. MediaSession identifies an active incarnation with an immutable encryption mode and owner generation. Subject is app-asserted identity. DeviceEnrollment binds that subject to endpoint key possession. Connection is one authorized presence; transport replacement is a new generation of that connection, not automatically another billable participant.

Publication identifies an authorized microphone, camera, screen or supported data source. Subscription identifies permission to receive a publication. Source declarations are not proof of media content; enforce track/count/bitrate permissions without claiming semantic content inspection (and require both `publish_video` and `publish_screen` whenever video lacks an explicit screen assertion, since a client cannot prove camera vs. screen over RTP alone).

Operator-only fleet resources and billing producers are not available through project application credentials.

## Candidate resource interface

| Operation | Candidate interface | Required behavior |
|---|---|---|
| Create room | `POST /v1/projects/{project}/rooms` | Backend authority, idempotency, project-bound app reference |
| Read room | `GET /v1/projects/{project}/rooms/{room}` | Policy/version and current session summary; authorized visibility |
| Issue or renew access | `POST /v1/projects/{project}/grants` | App backend reauthorizes subject; service checks restrictions and capacity; five-minute maximum grant |
| Administrative command | `POST /v1/projects/{project}/operations` | Typed action, scoped target, actor/delegation, expected policy version, idempotency |
| Observe command | `GET /v1/projects/{project}/operations/{operation}` | Separate durable acceptance, live enforcement and crypto outcomes |
| Reconcile events | `GET /v1/projects/{project}/rooms/{room}` plus operation reads | Notifications are hints, authoritative state is queryable |
| Read diagnostics | `GET /v1/projects/{project}/diagnostics` | Fixed bounded query parameters; no customer SQL or broad ClickHouse credentials |
| Read usage | `GET /v1/projects/{project}/usage` | Period, meter, provisional/final state and correction references |
| Delete project | Operator/account-authorized project lifecycle command | Revoke/stop access, asynchronous cleanup, separately retained evidence disclosed |

Platform API paths and Central-specific IAM resolution must be reconciled with FCV2 conventions before implementation; the public contract must not leak framework method names.

## Command and receipt sketch

```json
{
  "action": "deny_publication",
  "target": {"room_id": "room_opaque", "subject_id": "app_opaque"},
  "capabilities": ["publish_audio"],
  "expected_policy_version": 12,
  "reason_code": "app_moderation"
}
```

The authenticated backend supplies a separately bounded idempotency key. The service resolves project and actor authority from credentials; an actor field is attribution, not a way to assert authority.

```json
{
  "operation_id": "op_opaque",
  "policy_version": 13,
  "acceptance": "committed",
  "admission": "restricted",
  "media_enforcement": "pending",
  "crypto_membership": "not_applicable"
}
```

Media enforcement may become `confirmed`, `partial` or `unknown`; cryptographic membership may be `pending`, `confirmed`, `failed` or `not_applicable`. Persist timestamps, affected connection/owner generations and diagnostic reason codes. An old owner's acknowledgement cannot confirm enforcement on a replacement owner. A timeout never turns unknown enforcement into success.

Capability reduction stops affected existing media and blocks recreation. Removal invalidates targeted connection authority; ban additionally blocks new authorization for its explicit subject/room/project scope. Reopening a room or paying an invoice cannot remove an independent restriction.

## Grant and connection invariants

Bind signed grants to issuer/audience, project, room, session incarnation, subject, device enrollment where applicable, connection generation, allowed capabilities, issue/expiry time and relevant authorization versions. Exact signing algorithm/key distribution and possession-proof schema require reviewed specification. Backend keys are never shared media-signing keys.

Admission, renewal, reconnect, publication creation/resume and subscription changes must honor current restrictions. Checking JWT expiry only on initial join is insufficient. No successful local state replay can restore revoked authority after restart.

Participant authorization is at most five minutes; renewal starts one minute early. Without renewal, stop forwarding by expiry plus thirty seconds. The media owner's separate sixty-second lease, renewed every fifteen seconds, can require an earlier stop. Replacement ownership requires reliable old-owner fencing; a Redis lock alone does not stop packet forwarding.

Transient connection loss may recover while authorization permits it. Explicit removal, ban, room closure and project suspension are terminal for automatic recovery. Planned maintenance permits controlled authorized recovery to a new session incarnation, preserving logical room identity but not claiming transparent transport migration.

## Errors and events

Projects require explicit browser-origin allowlists, including development origins. Origin checks and CORS supplement credential validation; a non-browser caller cannot obtain authority by omitting Origin. Store idempotency key/request-digest/result mappings for twenty-four hours, scoped to project and command family. Retain administrative operation receipts for ninety days. After the deduplication window, require reconciliation by durable operation/resource identity before retry; financial finality identities have separate durable retention.

Errors need stable machine codes, request/operation IDs, retryability and optional retry-after information. Distinguish invalid credentials, insufficient authority, stale policy version, exhausted quota, unavailable capacity, expired authorization, closed room, incompatible encryption and temporary dependency failure. Do not expose another project's resource existence through error details.

Signed webhook envelopes carry stable event ID, schema version, creation timestamp, project/resource identity and resource version. Separate delivery-attempt identity from event identity. Retry for up to twenty-four hours; retain delivery history/manual retry for seven days. Retry and signature-rotation protocols remain to be specified. Delivery may duplicate or reorder and can fail permanently; receiving a webhook is not a precondition for enforcing a ban or charging substantiated usage.

## Telemetry and retention

Datum ingests authenticated metrics/logs/traces; ClickHouse serves reads. Customer-facing diagnostics must be authorized by the realtime service with fixed bounded queries, separate from operator Insights access. Authoritative project/resource mappings control access, not user-provided telemetry labels.

Independent deployments use an explicitly configured local trusted issuer/JWKS/audience arrangement; this requires a reviewed Datum authentication extension, not impersonation of Central or a mandatory FCV2 account. Datum may be colocated or supplied by the operator. Hosted deployments preserve Central/Atlas issuer validation. This agreement selects the trust boundary, not an already implemented capability.

Fleet metrics use bounded labels such as region, service, release and outcome. Do not put room/connection/user IDs in permanent metric labels. Scoped diagnostic records may carry opaque correlation IDs under explicit retention. Never include bearer tokens, endpoint private keys, media plaintext or unrestricted SDP/body dumps.

Accepted hosted windows: traces seven days; session diagnostics/logs thirty days; administrative/security audit ninety days. Retain active restrictions independently. Project deletion revokes access immediately, removes ordinary active-store data within thirty days and expires affected backups within thirty-five days. Financial and case records follow the separately agreed schedules below; they are not covered by these generic windows.

Accepted financial evidence window: detailed per-connection usage records remain for ninety days after invoice finalization. Keep compact totals, event-time tariffs, finalization/correction receipts and invoice references under Central's financial retention policy, without unnecessary participant identifiers. Retain sufficient finality/deduplication anchors to prevent old input from becoming a new charge after source-detail deletion. Central's exact financial retention configuration still requires verification; do not invent a statutory period.

Accepted case lifecycle: allow ordinary appeals for thirty days after decision notification. Keep raw attachments during investigation/appeal, then delete ninety days after the later of case closure and final appeal resolution, after the appeal window has ended. Keep minimized case summaries, decision rationale and appeal outcomes for one year after final case closure. Active restrictions retain only the minimal necessary supporting record while effective. An explicitly documented hold pauses applicable deletion, with a named owner and review at least every thirty days. These case records are separate from general ninety-day security logs; summaries must not become a copy of raw sensitive evidence.

Project owners can export their own usage, administrative actions and scoped diagnostics within the applicable windows. Reports/evidence require narrower case-review permissions. Exports exclude other projects, secrets, confidential reporter identity and sensitive investigation material. Record access to case evidence and deletion/hold actions. Project deletion must disclose separately retained financial/case records and must not make deleted ordinary data accessible after a backup restore.

## Financial readiness boundary

The realtime ledger owns authenticated facts, immutable final period revisions, corrections and publication receipts. Central owns consolidated invoice generation, collection and commercial suspension. Finalizing usage and creating an invoice are separate operations.

For each commercial owner/service/period, publish authenticated final meter totals and a readiness revision only after reconciliation or explicit waiver of unresolved usage. Central must atomically ensure that its invoice snapshot consumes that revision, with every scheduled/manual path respecting the gate. An unavailable producer is not equivalent to zero usage or readiness. The design calls for multiple-service seals, shared lock ordering, durable wake intents and recovery sweeps. Exact schema adoption and implementation remain open.

Duration and byte quantities remain integers in source evidence. Split by event-time customer, tariff and period. Decimal GB conversion and monetary rounding occur at documented aggregation boundaries. Never use browser statistics or Datum inserts as the sole source of charges.

## Remaining qualification

Complete token/key/proof schemas, retry custody, origin policy, self-host Datum issuers, E2EE membership/media binding and failure recovery, financial/case retention, metering counters/checkpoints/reservations, Central finality fencing and exact deployment contracts. Run no production launch from this draft. The handoff must distinguish unmeasured limits from demonstrated behavior and identify each required security, restore, partition and billing reconciliation test.
