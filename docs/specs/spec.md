# FCV2 realtime architecture handoff

Status: consolidated architecture for implementation planning, 2026-10-30. Detailed engineering contracts remain drafts where identified. Later decisions are recorded in the [ADRs](../adr/). Runtime qualification and production launch approval are separate.

## Product and first consumers

Deliver an independently usable realtime service built on **mediasoup**, plus a framework-independent JS/TS SDK, React/Vue bindings and optional first-party processing. Suite Meet is the first full application consumer, not the authority that every other customer must install. Hosted and independent self-hosted distributions use the same engine and security semantics.

Base scope is audio, camera video, screen sharing, required signaling, connectivity, scoped data transport, authorization and operations. Recording, speech processing and meeting intelligence are optional products with separate workers. They share project identity, SDK family and the hosted Central invoice. The full Meet preset includes the optional capabilities required for existing Suite behavior; core-only users do not run inference or recorder workers.

Independent applications supply their own identity and business policy. Independent operators need neither Suite Cloud nor an FCV2 account. Local usage/export and Datum remain available without hosted settlement, call-home or an FCV2 kill switch.

## System ownership

| Owner | Authoritative responsibility | Integration contract |
| --- | --- | --- |
| Application backend, including Suite Meet | End-user identity, roles, lobby decisions, human policy, application records and artifact access | Project-scoped backend credentials; service-issued final grants; no browser secret |
| Suite Cloud | Suite site/environment provisioning, lifecycle defaults and Suite commercial packaging | One operator Central team; one realtime project per independent site/environment; site-scoped credentials |
| Realtime control app | Projects, durable rooms, grants, restrictions, operations/outbox, session ownership and processing authorization | Standalone Frappe/MariaDB; Node media execution is separate |
| Realtime regional controller | Placement, generation-bound leases, desired fleet release, drain, canary and recovery coordination | Scoped Atlas provisioning/fencing adapter; actual stop proof required |
| Mediasoup workers and TURN | Authorized media forwarding, native deadlines, transport closure and qualified normalized counters | Patched, pinned worker/relay artifacts; no human role or inference policy |
| Central | Hosted teams/capabilities, service enrollment, accepted tariffs, usage receipts/seals, invoices, collection and delinquency | Customer-delegated versioned producer intake and pre-draft readiness; source changes required |
| Atlas | Regional VMs, networking and infrastructure lifecycle | Actual host failure domains and fencing semantics require qualification |
| Runway / CI | Supported build, test and release workflow execution | Does not replace the realtime fleet controller; use only verified capabilities |
| Datum / ClickHouse | Authenticated operational ingestion and finite diagnostic storage | Datum remains write-only; realtime authorizes customer reads through restricted queries |
| Processing control and workers | Scoped recording, speech runs, durable processing jobs and artifact manifests | Independent compute pools; provider/renderer adapters; no arbitrary code inside SFU |
| Suite Drive adapter | Room Owner artifact ownership, sharing, publication and notifications | Run/artifact idempotency and deletion fences; no implicit attendee access |

Central commercial ownership is not permission to read another site's diagnostics or meeting content. Operator emergency actions have distinct authority, scoped targets and audit. The hosted ownership table describes the intended integration boundaries.

## Resources and authority

A **Project** is the credential/quota/isolation boundary; production and staging use different projects. A **Room** is durable application identity/policy. A **Media Session** is one live incarnation with fixed encryption mode and a fenced owner generation. A **Subject** is an opaque app-asserted identity, not proof of a unique human. A **Connection** is one authorized endpoint presence. A **Publication/Subscription** identifies scoped media rights. Processing runs are separate service identities with explicit source/output capabilities.

Applications authenticate their users and request service grants. The service intersects operator/project/room/subject restrictions, checks policy versions and resource capacity, then issues bounded access. The SDK does not mint privileges. Renewals recheck application authorization; a still-open socket is not permission to renew. Backend, participant, operator, fleet, billing and telemetry credentials use separate scopes/audiences.

Default one active connection per subject/room, with explicit takeover or additional-device permission. Intentional devices are separately authorized and metered. Transient transport recovery does not automatically create a second participant charge. Closing a room blocks future sessions until explicit reopen; ending a session invalidates that incarnation but permits a later authorized session. Reopen does not clear bans or independent holds.

See [public resource/operation sketches](contracts.md) and [credential/persistence contracts](integration-contracts.md). External route names are not published. Exact proof encodings and capability schemas remain a closure item; no unreviewed crypto protocol is implied by an illustrative JWT payload.

## Moderation and encryption

| Action | App responsibility | Service result |
| --- | --- | --- |
| Request mute | Ask the participant | Client may comply; not durable publication denial |
| Stop publication | Authorize target/action | Current track stops; future publication needs its normal permission |
| Deny publication | Set persistent scoped restriction | Reject new matching publications and stop existing affected forwarding |
| Remove | Decide removal | Invalidate presence/grants; fresh app admission may permit reentry |
| Ban | Decide durable denial and scope | Refuse new admissions and remove affected connections |
| End session / close room | Authorized lifecycle action | End current incarnation / additionally block future sessions |
| Emergency project/room cutoff | Hosted operator abuse/security authority | Scoped admission/media stop with audit; no content-inspection claim |
| Start processor | App policy, notices and selected outputs | Scoped run grant; processor cannot escape moderation or gain undeclared tracks |

Administrative operations atomically persist desired policy, stable identity/digest and delivery intent. Receipts distinguish accepted, media-enforced and crypto-complete. A command acknowledgement alone does not prove packet forwarding stopped. Durable reconciliation is possible after notification loss.

Reachable-node enforcement target is at most ten seconds from durable acceptance. Participant grants last at most five minutes, renewal begins one minute early, and media stops by expiry plus thirty seconds without renewal. The independent owner lease is sixty seconds with fifteen-second renewal; it may stop media earlier. These are adopted targets requiring fault testing, not existing measured guarantees.

Mediasoup native ingress/egress/send checks and an independent supervisor enforce deadlines even if Node stalls. Generation-bound request/response renewal cannot extend authority merely because a delayed response arrived. Queued/in-flight bytes cannot be recalled: the contract stops new forwarding/submission and bounds local queue handling. Ambiguous VM suspension/restore or unproven local clocks require infrastructure proof that the old VM/NIC cannot forward before replacement. Without proof, remain unavailable rather than risk two owners. See [ADR 0029](../adr/0029-gateway-media-authority.md) for the later gateway and supervisor enforcement decision.

E2EE is fixed per session. Reuse and independently qualify the existing MLS direction; authenticate endpoint identity and key possession. Membership removal fences transport and rekeys. Affected outgoing media pauses until keys are ready; a thirty-second rekey attempt timeout exposes error and authorized recovery, not plaintext fallback. Past received content cannot be erased. Device loss requires fresh enrollment and does not inherit prior verification.

Launch amendment — Flock media E2EE is deferred under [decision 0031](../adr/0031-e2ee-deferred.md). Apps can encrypt media themselves under [decision 0062](../adr/0062-app-owned-media-encryption.md).

Managed recording/transcription is unavailable in E2EE sessions initially. Future processing requires an explicitly admitted decrypting endpoint, honest notice/trust policy and protected outputs. Local processing can be an extension, but no server secretly obtains meeting keys.

## Regional runtime and capacity

Initial hosted release is a controlled beta in one qualified region, without an asserted SLA. Keep media, TURN, control, diagnostics, source storage and backups within allowed regional placement. No silent cross-region failover. One worker owns a session initially; no implicit room sharding. A worker failure affects its resident sessions; a node failure affects all resident workers. Recovery is visibly interrupted, freshly authorized and generation-fenced.

Hosted baseline: dedicated media VMs, separately operated TURN pool, at least two media VMs with measured spare capacity sufficient for the largest admitted node failure, two API instances, one active fenced controller plus standby, MariaDB primary/replica on different VMs and operator-controlled fenced failover. Redis is coordination/cache/jobs, not sole policy or financial truth. Distinct VMs alone do not prove distinct physical failure domains.

| Qualification envelope | Meaning |
| --- | --- |
| 100 participants / session | Initial test workload, not demonstrated capacity |
| 25 simultaneous camera publishers | Publication envelope to qualify |
| Up to nine received cameras / participant plus one screen share | Target subscription profile; audio remains available under resource policy |
| Adaptive camera up to 720p, screen up to 1920×1200 | Profile targets, not guaranteed delivered resolutions |
| Eight-hour endurance run | Test duration, not a normal call-duration cap |
| Direct IPv4 UDP plus TURN UDP/TCP/TLS443 | Required connectivity cases; qualify IPv6 additionally |
| 24-hour planned drain | Operator maintenance bound, not a meeting limit; warnings at ten minutes and one minute |
| Daily full backup, continuous history export | Five-minute export-lag and one-hour recoverable-DB restore drill targets, not regional disaster promises |

Admission uses a versioned qualified capacity profile: worker CPU/packet/network envelopes, connection/publication/egress limits, pool reserve and measured placement feasibility. Reject new joins/publications before consuming failure reserve; do not silently evict users to admit others. Autoscale new nodes before reserve is exhausted, accounting for measured boot/readiness time. Scale in only after drain. Exact safe thresholds must be selected from benchmark evidence; they cannot be inferred from CPU cores or container health alone.

## Telemetry, privacy and retained evidence

Use project-specific diagnostic resources stamped from trusted assignment, with node/fleet identities separate. Browsers provide untrusted observations bound to their authenticated connections. No names, content, keys, bearer tokens or unrestricted SDP in ordinary telemetry. Send asynchronously with bounded queues/retries and explicit drop counters. Datum outage alone does not end calls; stale health blocks rollout promotion. Local enforcement/admission do not depend on a dashboard query.

Accepted customer access is application-enforced through fixed project-authorized queries and a restricted service reader. This trusts the query module; it is not database-level per-project isolation against its compromise. No general Insights credentials reach customers. Independent Datum accepts an explicitly configured local issuer/JWKS/audience. Realtime write tokens last five minutes and stale key/revocation state closes ingestion until recovery; precise freshness bounds still require selection.

| Record | Retention / lifecycle |
| --- | --- |
| Traces | Seven days |
| Operational logs/session diagnostics | Thirty days; no backups of disposable telemetry |
| Administrative/security audit | Ninety days in a separately durable owner |
| Active bans/restrictions | Minimal support while effective; independent of log expiry |
| Detailed billable evidence | Ninety days from Central's first valid Draft-to-Open event or terminal zero-charge/no-invoice receipt |
| Compact financial totals, tariffs, receipts, invoice/correction references | Central-owned approved schedule required before paid launch; automatic purge protected until established |
| Raw abuse attachments | Through investigation/appeal, then ninety days after later closure/final appeal resolution once appeal window has ended |
| Case summary/decision history | One year after final closure, minimized rather than copied raw evidence |
| Appeals / holds | Thirty-day ordinary appeal window after notification; documented holds/open cases reviewed at least every thirty days |
| Project deletion | Immediate access revocation; ordinary active-store purge within thirty days; affected backups expire within thirty-five days; disclosed financial/case exceptions |

Deletion intents are durable database records protected by backups and off-machine binlog archiving. Replay available history and reconcile before restored access opens. Missing or uncertain deletion/restriction history keeps affected access closed; the unarchived tail is not guaranteed recoverable. Query-time expiry does not prove physical purge; account for replicas, object versions, temporary exports and backups. Telemetry exclusion must cover whole-machine snapshots too. Financial and case records are not stored solely in Datum.

## Metering, billing and cost model

Retail units are established participant-connection minutes plus outbound decimal GB. Muted established connections count; failed setup/lobbies/disconnected intervals do not. Aggregate source seconds without reconnect rounding. Byte definition is successfully submitted attributable inner WebRTC datagrams during authorized established connectivity, including specified encrypted headers/RTX/padding/control, excluding outer IP/UDP/TCP/TURN/TLS carriage. It is not proof of playback. Count a relayed leg once at the participant-facing TURN boundary, not also at SFU-to-TURN. Known failed or ambiguous sends and unproven crash tails are waived.

Qualified source counters feed a durable ledger/outbox with boot/generation/sequence identities and event-time customer/tariff binding. Datum/browser observations do not create charges. Out-of-order receipt/replay rules preserve immutable history and detect conflicts. Bounded durable spool pressure blocks new risk before exhaustion; security stops never wait on a billing flush. Existing usage that cannot be substantiated is waived rather than reconstructed.

Central must repair service-only usage discovery, which currently depends on VM-derived regions in the inspected path. Historical service enrollment creates obligations even after cancellation or zero usage. Revisioned usage receipts feed a complete immutable service seal; all required service seals gate a consolidated invoice snapshot before any Draft path. Durable wakes plus recurring sweeps recover delayed drafting and collection. After seventy-two hours reconcile supported totals and waive evidence gaps; if publication itself is unavailable, keep the invoice held. Never fabricate zero readiness.

Late debits after sealing are absorbed by default. Overcharges use linked corrections/credits under Central's financial state machine. Central owns delinquency; no separate invented SFU grace period. The detailed-evidence timer starts from effective invoice opening/no-invoice completion, not payment or notification arrival. Long-term financial retention is not established by current payment-log pruning. See [ADR 0028](../adr/0028-control-delivery-and-usage-retention.md).

Default budgets alert and stop new joins/publications while existing authorized use continues. This is not a strict cap. Optional hard caps require reserved spending exposure, enforceable rate/deadline bounds and a proven overshoot limit; do not enable an unqualified guarantee.

Managed processing prices include required internal media transport without an additional ordinary participant charge for managed workers. Processing/storage remain explicit. Customer-hosted processors need a documented transport tariff. Suite can bundle allowances independently of FCV2 metering. Exact rates, allowance allocation and currency rounding are paid-launch gates.

Cost workbook inputs and equations:

- `connection_minutes = sum(eligible_connected_ms) / 60000` after overlap correction.
- `retail_GB = sum(qualified_outbound_bytes) / 1e9` after direct/relay segmentation.
- `base_charge = sum(event_time_meter_quantity × accepted_rate)` after the explicitly scoped allowance and Central rounding rules.
- `operator_cost = media + TURN + control/DB + reserve + storage + telemetry + backups + network + support/operations + processing_compute`. Internal relay traffic and replica traffic remain operator costs even when excluded from retail GB.
- `processing_charge = recording_units × recording_rate + speech_units × speech_rate + storage_units × storage_rate + explicit_model_job_charges`; select exact units before pricing. No second inference charge merely for showing captions and persisting compatible results.

Illustrative traffic arithmetic only: ten connections each receiving an average 3 Mbps for one hour imply 600 connection-minutes and 13.5 decimal GB. One hundred connections each receiving 8 Mbps for one hour imply 6,000 connection-minutes and 360 GB. These are synthetic assumptions, not the qualification workload, measured codec bitrates, path overhead or quotations. Measure actual per-path billing bytes and infrastructure bills before computing margin. Do not use vendor list prices as evidence of our costs.

## Optional processing and Suite parity

Provide one processing control module and separately scaled recording/composition, live speech and batch worker pools. Workers use scoped service identities and the public processor interface. Customers may self-host supplied packages or bring their own processor without Suite Cloud. No untrusted plugin runs inside the SFU process. Failed processing must surface unavailable/partial output without stopping the meeting.

Meet's composed Shared Stage recording ships first; raw tracks follow separate qualification. Preserve independently selected video and transcription outputs, Room Owner artifact ownership, notifications, Drive access and deletion fences. Original Transcript remains the existing operator-controlled batch workflow; saving live captions is not an equivalent replacement. Compatible processing can share inference, but different quality/model/language requirements remain distinct work. Summaries/minutes consume authorized transcripts and are separate optional artifacts, not silent rewrites of source text.

Managed captured audio uses regional replicated object storage with durable segment manifests, stable identities/checksums and bounded spooling. Only qualified durable acknowledgements plus committed references establish committed source; node-local buffered audio can be lost and must appear as a gap. Replica/object-version deletion follows explicit source retention. Compact self-host may accept local-disk loss with disclosure. Initial managed E2EE processing remains disabled.

See [SDK lifecycle](stability-sdk-lifecycle.md), [framework bindings](../adr/0008-framework-sdks.md) and the [integration contracts](integration-contracts.md) for ownership, compatibility and migration. Feature parity is a pre-cutover test requirement, not a claim that every earlier Suite specification is already implemented.

## Deployment and customer journeys

**Hosted independent developer:** Central enrolls the team's realtime service; realtime provisions a project and allowed region/origins/quotas. The developer backend obtains scoped credentials, maps its identities/rooms and requests grants. JS/React/Vue clients use those grants directly with realtime. Optional processing is enabled per project/run. Central receives service usage even if that team owns no VM. App users need no Suite or Central accounts.

**Suite SaaS:** Suite Cloud provisions a project for each stable site/environment under the operator team. Meet handles app identity and permissions and consumes the same supported SDK/processing interfaces. Site-scoped credentials never grant another site's resources. Per-project cost attribution remains available while Central bills the operator team. Existing Drive artifacts and Calendar URLs keep their app identity during migration.

**Independent self-host:** install the core preset or full Meet infrastructure preset with pinned artifacts, local credentials/issuer, configured Datum and storage. Compact single-host mode is not HA. Production separation uses the same distribution with independently qualified hosts/storage. No hosted enrollment is required; paid third-party model usage is never silently configured. Verify networking, TLS, direct/TURN media, authority stop, diagnostics isolation and selected artifact storage before readiness.

**Hosted release:** CI/Runway-supported workflows build and test immutable images/packages. The realtime controller records desired release, requests scoped Atlas resources, checks real network/media readiness and starts synthetic/new-session canaries. Additive schema migrations support mixed releases. Healthy and fresh Datum evidence plus correct metering/authority tests permit promotion. Stop new sessions on old workers, drain for at most twenty-four hours with notices, and retire after sessions/jobs finish or controlled interruption. Never treat Atlas action acceptance as node-stop proof.

**Rollback:** change eligible new-session placement to the known-good compatible release. Keep healthy active sessions and pending processing jobs with their recorded versions. A safety stop produces explicit interruption and fresh authorized recovery. Do not restore a database to undo a rollout or erase new bans/billing/deletion state. Destructive migrations wait until old readers/jobs/rollback artifacts are retired; incompatible changes need forward repair.

**Restore:** use MariaDB backups plus continuous off-machine binlog archiving; retain the five-minute recovery-point target without promising zero loss. Fence old writers/media owners, recover in isolation through the available continuous binlog history, invalidate uncertain authority and reconcile security/deletion and financial state before reopening. Reconcile unknown payment outcomes with the provider. Missing security/deletion evidence keeps affected projects closed pending resolution. A separate recovery-journal cluster and journal checks on authority renewal are not launch requirements. The archive/restore runbook and drill remain engineering deliverables.

## Implementation sequence and evidence

The [safety and recovery contract](safety-recovery-contract.md) describes recovery requirements and ownership. The backup and off-machine binlog decision supersedes the earlier recovery-journal proposal.

| Stage | Owner | Deliverable and exit evidence |
| --- | --- | --- |
| Close safety contracts | Realtime/security, Atlas, Central and Datum owners | Close open design decisions and pin proof/counter/fencing/recovery protocols; name financial records owner |
| Establish artifact and schema foundations | Realtime + SDK owners | Versioned schemas, protocol negotiation, reproducible package/image manifests, additive migrations, isolated packed consumers |
| Qualify authority and accounting | Media + TURN + billing owners | Native stall/suspend/partition tests, stale-owner exclusion, equivalent direct/relay counters, duplicates/reorder/crash/restore reconciliation |
| Build independent vertical slice | Realtime + Datum owners | Non-Suite app and self-host issuer working; cross-project denial; bounded outages; operation observation and deletion tests |
| Extract processing and Meet adapters | Processing + Suite owners | Captions/capture/Drive parity inventory, committed-source recovery, renderer protocol, no paired-output loss or duplicate publication |
| Qualify operations and migration | Release + Atlas + Suite owners | Capacity profile, reserve/loss tests, 24-hour drain behavior, canary/rollback/restore, per-site session routing and pending-job custody |
| Controlled hosted beta | Service operator | Scoped tenants/region/quotas, truthful unsupported features, support runbooks, reconciled usage; no unearned SLA |
| Paid/public release | Commercial + security + service owners | Approved tariffs/retention, independently reviewed E2EE, published compatibility/limits and completed required gates |

No production execution is authorized by this specification. Structural decisions may guide implementation planning, but unresolved design rows cannot be disguised as future load tests.
