# Multi-node deployment plan

How hosted Flock moves from one host to one Control site with separate Media Nodes and Tern Nodes. The decisions and their reasons are in [ADR 0062](../adr/0062-control-and-media-nodes.md).

```text
Suite backend ──HTTPS──► API gateway ─┐
                                      ├─ Control VM: Frappe site, MariaDB, Redis,
                                      │  recorder, transcription workers ──► Pathway
                                      │
                       private network│ grants, leases, usage
                    ┌─────────────────┴─────────────────┐
                    ▼                                   ▼
              Media Node 1                        Media Node 2 ──captions──► Pathway
                    ▲                                   ▲
                    └──── signaling and media ──────────┘
                                   │
Browser ───────────────────────────┴──── or relayed through ────► Tern Node
```

Each phase ships on its own and leaves production working. Phases 1 and 2 change no infrastructure.

## Phase 0: protect what runs today

1. Send backups off the host (`FLOCK_BACKUP_UPLOAD_CMD`), and store the backup key somewhere other than the backups.
2. Make `install.sh` restart MariaDB when `mariadb.cnf` changes. Today it does not, which left binary logging off and every nightly backup failing.
3. Make the recorder part of the installer. Production runs it from a hand-written unit that upgrades do not restart, so it keeps running old code.
4. Restore a backup on a clean machine. Phase 3 depends on this working.

**Done when** a backup from the previous night, fetched from off the host, restores and starts.

## Phase 1: make Flock node-aware, still on one host

**Control**
- Add a `Media Node` DocType: name, signaling URL, private URL, secret hash, status (`Pending`, `Active`, `Draining`, `Retired`), last heartbeat, load, release.
- Add an internal `node-heartbeat` call that reports load and release, and returns the node's status.
- Add a node field to `Session`, set when the session is created. Pick the `Active` node with a recent heartbeat and the least load. With no node available, refuse with `media_capacity`.
- Return `signaling_url` from `issue-grant`.
- When the assigned node is no longer available, choose another as soon as its leases have expired.
- Accept a node's own secret, and refuse session calls from a node that is not assigned to the session. Accept the fleet secret until every node has its own.

**Gateway**
- Add an API-only mode that starts no media Workers, and serves `/v1/*`.
- Run transcription and recording maintenance and recording usage only in that mode. `webhook-claim` already skips rows another caller has locked, and `pending` is already limited to the caller's sessions.
- On `Draining`, take no new sessions and keep the current ones.

**Finch and Suite**
- Finch: let `freshGrant` return a signaling URL, and use it when reconnecting. Today it always reconnects to the first URL.
- Suite: use `signaling_url` from the grant. The backend builds it from `flock_url` today, and `usePlatformConnection.ts` rejects a fresh grant whose URL changed.

**Done when** production runs this as one node, and a local test with two gateways shows that:
- a room's participants all reach the same node
- a drained node gets no new rooms while its call continues
- after a node is killed, its participants meet again on the other one

## Phase 2: install roles separately

1. Add `install.sh --role control|media|tern`. No role keeps installing everything, for self-hosting.
2. `media`: gateway, Workers and caption workers. Takes the Control URL, node name and node secret; installs no MariaDB, Redis or Python app.
3. `tern`: package what `scripts/turn-host.sh` does today as systemd units, with TLS on 443.
4. Bind Control's internal API to the private address, and refuse to start it on a public one.
5. Make Control installable by Pilot: declare its Frappe version range, and declare the internal API, API gateway, recorder and transcription workers as Pilot app processes. Check first that Flock runs on a Frappe release Pilot supports, because Flock pins its own Frappe revision today.
6. Support Ubuntu 26.04, the base image other FC v2 services use on Atlas. The installer is tested only on 24.04.

**Done when** three clean machines installed by role carry a call, including one relayed participant, captions, a transcript and a recording.

## Phase 3: move production to Atlas

**Set up**
1. Get a tenant for Flock and an API token limited to it.
2. Create four VMs by hand: one Control, two Media Nodes, one Tern Node. Give Media and Tern Nodes a public IPv4 each. Add a placement rule that keeps the Media Nodes on different hosts.
3. Set the firewalls:

| VM | Open to everyone | Open to Flock's private network |
|---|---|---|
| Control | TCP 80 and 443 | Internal API from Media Nodes |
| Media Node | TCP 80 and 443; UDP and TCP media ports | Recorder connections from Control |
| Tern Node | TCP 80 and 443; TURN port over UDP and TCP; UDP relay range | Health endpoint from Media Nodes |

4. Set each VM's throughput limit well above expected traffic, since Atlas drops the excess.
5. Give each node a DNS name under `flock.frappe.cloud` and its own certificate.
6. Test with a separate project: a call with captions, a transcript and a recording, then a drain and a killed node.

Start with 4 vCPU and 8 GB for Control and Media Nodes, and 2 vCPU and 4 GB for Tern. These are guesses to be corrected from real load.

**Cut over**, with no active rooms:
1. Lower the DNS TTL a day ahead.
2. Stop the old gateway, let usage finish delivering, and take a final backup.
3. Restore it on the new Control site, with the recordings that have not been collected and the provisioner token hashes.
4. Point `flock.frappe.cloud` at the new Control VM. Suite and Suite Cloud need no change.
5. Make a real call, and check join, captions, transcript and recording.

**Roll back** by pointing DNS at the old host and starting it. Anything written after the cutover is lost, so decide within the first hours. Keep the old host for two weeks.

**Done when** production has run on Atlas for two weeks and the old host is gone.

## Phase 4: manage nodes from Control

1. Add an Atlas client that creates, reads and deletes VMs and sets their firewalls. Cargo's `atlas_client.py` is the model.
2. Create a node from Desk: VM, address, DNS, certificate, install, health check, then `Active`. Record each step so a failed one can be retried without creating a second VM.
3. Retire a node: drain, wait for its sessions to end, deliver its usage, then delete it.
4. Upgrade node by node: drain, upgrade, check, reactivate. Stop at the first failure.

**Done when** a node can be added, upgraded and removed during live calls without a shell or a dropped participant.

## Later

Not needed for Suite, in likely order:
1. A second Tern Node.
2. Metrics to Datum, with Beacon alerts for silent nodes, event-loop lag, packet loss and failed backups.
3. A standby for Control.
4. A production Pathway URL and key, before any customer other than Suite.
5. Flock as a billed service in Central: a `Service` entry with its meters, and signed usage reports.
6. A second region.

## Open questions

| Question | Who | Blocks |
|---|---|---|
| Where do off-host backups and the backup key go? | Flock | Phase 0 |
| Does Flock run on a Frappe release Pilot supports? | Flock | Phase 2 |
| Who issues and renews Flock's Atlas token, and which tenant is it for? Cargo's token lasts a year. | Atlas, Central | Phase 3 |
| Which region has spare public IPv4 addresses? | Atlas | Phase 3 |
| Can Flock's VMs be kept from being moved to another host during calls? | Atlas | Phase 3 |
