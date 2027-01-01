# Multi-node deployment plan

How hosted Flock moves from one host to one Control site with separate Media Nodes and Tern Nodes. The decisions and their reasons are in [ADR 0063](../adr/0063-control-and-media-nodes.md).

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
- Add a `Media Node` DocType: name, signaling URL, status (`Active`, `Draining`, `Retired`), last heartbeat, load, release. A node registered by `flockctl node secret` is `Pending` until its first heartbeat.
- Add an internal `node-heartbeat` call that reports load and release, and returns the node's status.
- Add a node field to `Session`, set when its first grant is issued. Pick the `Active` node with a recent heartbeat and the least load. With no node available, refuse with `media_capacity`.
- Return `signaling_url` from `issue-grant`. `FLOCK_MEDIA_NODES=1` turns placement on; without it, any gateway may run a session and the gateway that answers names its own `FLOCK_SIGNALING_URL`.
- When the assigned node is no longer available, choose another as soon as its leases have expired.
- Accept a node's own secret, which opens only the calls a media gateway needs, and only for sessions assigned to that node. After a session moves, its earlier node can still deliver the usage, receipts and releases of the generations it ran. Node secrets need `FLOCK_MEDIA_NODES=1`, because without placement no session belongs to a node. Accept the fleet secret until every node has its own. Waiting in a lobby is the exception: `lobby-enter` and `lobby-leave` need any node's secret and the guest's own grant. Waiting takes no lease, so the session can move while a guest waits on the old node. Calls that continue a capture or transcription are another: they need the random gateway ID chosen by the node that started it, so that node can still stop it after a move. Retiring a node immediately clears and revokes its secret, stops advertising it in placement, and fences its in-flight requests.

**Gateway**
- `FLOCK_GATEWAY_MODE=api` starts no media Workers and serves `/v1/*`. `media` serves signaling and answers no backend request except `/v1/rtp-capabilities`. The default, `all`, does both.
- Only `api` and `all` deliver webhooks and run transcription and recording maintenance and usage. Run exactly one of them.
- Control puts role changes and lobby decisions made through `/v1/rooms/manage` in its Outbox, and the gateway that runs the session tells its clients. It polls every second, or at once when it received the request itself.
- A `media` gateway gives the recorder its own signaling URL, since the recorder runs on another machine.
- When upgrading split-host TURN (`flock-turn-health` + `media` gateways) across the domain-separated health HMAC cutover (`flock-turn-health-v1`), upgrade the Tern and Media hosts together so remote health verification stays synchronized.
- Draining needs no gateway code: Control stops naming the node in new grants.

**Finch and Suite**
- Finch: let `freshGrant` return a signaling URL, and use it when reconnecting. Today it always reconnects to the first URL.
- Finch: when a session moves while a guest waits in its lobby, get a fresh grant and keep waiting on the new node. Today the guest's join fails once the host admits them.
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
5. Make Control installable by Pilot: declare its Frappe version range, and declare the internal API, API gateway, recorder and transcription workers as Pilot app processes. Control's tests pass on Frappe `develop` as of 22 December 2026, which is what Central's nightly image tracks. CI holds a call across three machines with Control installed by Pilot, on the latest `develop`.
6. Test the installer on Ubuntu 26.04 in CI. Central's Frappe images are built on it, and production already runs on it, but CI covers only 24.04. Media and Tern Nodes can use Central's plain 24.04 image.

**Done when** three clean machines installed by role carry a call, including one relayed participant, captions, a transcript and a recording.

## Phase 3: move production to Frappe Cloud

**Set up**
1. Create a Flock team in Central and an API key with only `Servers: Write`. Keys last at most a year, so record who renews it.
2. Create four servers in Central: Control from the nightly Frappe image, and two Media Nodes and one Tern Node from the Ubuntu image. Give Media and Tern Nodes a public IPv4 each. Turn on termination protection and turn off idle sleep. Ask Atlas to keep the Media Nodes on different hosts.
3. Set the firewalls:

| Server | Open to everyone | Open to Flock's private network |
|---|---|---|
| Control | TCP 80 and 443 | Internal API from Media Nodes |
| Media Node | TCP 80 and 443; UDP and TCP media ports | Recorder connections from Control |
| Tern Node | TCP 80 and 443; TURN port over UDP and TCP; UDP relay range | Health endpoint from Media Nodes |

4. Check that each server's throughput limit is well above expected traffic, since Atlas drops the excess.
5. Turn on Pilot's scheduled site backups and connect object storage. Until that is connected, backups stay on the Control server.
6. Give each node a DNS name under `flock.frappe.cloud` and its own certificate.
7. Test with a separate project: a call with captions, a transcript and a recording, then a drain and a killed node.

Start with these sizes. They cost $125 a month at [Frappe Cloud's prices](https://docs.frappe.io/cloud/new/servers/price-comparison) of November 2026, against $220 for the first guess of 4 vCPU and 16 GB for each Media Node and 1 vCPU and 4 GB for Tern. Tax, public IPv4 and transfer are extra.

| Server | Size | Price | Why |
|---|---|---|---|
| Control | 2 vCPU, 8 GB | $40 | One recording takes about a quarter of an Apple M4 core, so perhaps 60% of a vCPU. Everything on Control together used about 650 MB when idle |
| Media Node, each of two | 2 vCPU, 8 GB | $40 | 50 four-person calls, each person receiving the other three at 360p, took 51% of an M4 core including the gateway. The gateway and one Worker used 560 MB. Two caption workers add about 85 MB idle and 130 MB each with 32 speakers |
| Tern | 0.25 vCPU, 1 GB | $5 | 48 relayed people at 1.1 Mbit/s each way took 8% of an M4 core and 22 MB, and 24 over TLS took the same. Building coturn on it takes a while; resize if the first install runs out of memory |

While fewer than about 80 people are in calls at once, two Media Nodes of 1 vCPU and 4 GB at $20 each should do, which brings the total to $85. Traffic equal to 27 four-person calls at 360p took 22% of an M4 core and about 390 MB, so perhaps half of one vCPU. A second Media Node is there for upgrades and failures; without it the total is $20 less, but calls stop while the node is upgraded.

Control can start smaller too, at 1 vCPU and 4 GB for $20, bringing the total to $65. With 80 people in 20 calls it used under 2% of an M4 core and 740 MB, 80 people joining at once took about 1.3 seconds of processor time, and each transcript being captured added about 0.3%. The recorder needs most of what is left: 14 to 28% of an M4 core and about 900 MB while it runs. Keep to one recording at a time there, and go back to 2 vCPU if recordings stutter.

The cheapest start is one host. `deploy/install.sh` without a role puts everything on a single server, and for the same 80 people one of 2 vCPU and 8 GB should do, at $40: the calls need about half a vCPU, a recording about 0.6, and all of it together under 3 GB. With `FLOCK_TURN_DOMAIN` set, TURN keeps port 443 there too. In exchange, an upgrade or a failure stops every call, and calls share the processor with recordings, which give way to them. Move to separate hosts when calls must survive that.

Captions and transcripts are billed by the minute on top, and at any real use they cost more than the servers.

These loads were measured on an M4 with made-up callers. We assume a shared vCPU does 40 to 50% of an M4 core's work, which nobody has checked on Frappe Cloud. Measure it on the first node before the cutover, then resize: billing is by the hour, but a resize restarts the server, so drain it first.

A gateway starts one Worker unless `FLOCK_WORKERS` says otherwise, and each Worker takes at most 200 people. A 4 vCPU node with the defaults would therefore leave half its processors idle. Add a Worker for each vCPU beyond the first two, and only when a node nears 200 people or 60% CPU.

**Cut over**, with no active rooms:
1. Lower the DNS TTL a day ahead.
2. Block new joins at the old host's proxy, then wait with the gateway still running until `/metrics` shows no peers and both `flock_metering_pending` and `flock_metering_deferred` at 0. Closing a gateway delivers only one batch, so usage left in its local spool would be lost with the host.
3. Stop the old gateway. If its spool gained records while closing, start it again until they are delivered. Then stop it and take a final backup.
4. Restore the backup on the new Control site, with the provisioner token hashes. `flockctl backup` leaves out recordings, so copy those not yet collected separately and compare their checksums.
5. Point `flock.frappe.cloud` at the new Control VM. Suite and Suite Cloud need no change.
6. Make a real call, and check join, captions, transcript and recording.

**Roll back** by pointing DNS at the old host and starting it. Anything written after the cutover is lost, so decide within the first hours. Keep the old host for two weeks.

**Done when** production has run on Frappe Cloud for two weeks and the old host is gone.

## Phase 4: manage nodes from Control

1. Add a Central client that creates, reads and terminates servers and sets their firewalls, using the team's API key. Server actions run in the background, so poll each one until it finishes.
2. Create a node from Desk: server, address, DNS, certificate, install, health check, then `Active`. Record each step so a failed one can be retried without creating a second server. Reusing the same `request_key` makes Central return the first server instead of creating another.
3. Retire a node: drain, wait for its sessions to end, deliver its usage, then delete it.
4. Upgrade node by node: drain, upgrade, check, reactivate. Stop at the first failure.

**Done when** a node can be added, upgraded and removed during live calls without a shell or a dropped participant.

## Later

Not needed for Suite, in likely order:
1. A second Tern Node.
2. Metrics to Datum, with Beacon alerts for silent nodes, event-loop lag, packet loss and failed backups. Done ([ADR 0066](../adr/0066-telemetry-to-datum.md), [ADR 0075](../adr/0075-alert-through-beacon.md)). Packet loss has a chart but no alert yet.
3. A standby for Control.
4. A production Pathway URL and key, before any customer other than Suite.
5. Flock as a billed service in Central: a `Service` entry with its meters, and signed usage reports.
6. A second region.

## Open questions

| Question | Who | Blocks |
|---|---|---|
| Where do off-host backups and the backup key go? | Flock | Phase 0 |
| Are public IPv4 and firewalls turned on for the Flock team, and what does an IPv4 cost? Both are behind Central feature flags. | Central | Phase 3 |
| How is transfer beyond the included amount billed, and is that amount per server or per team? Media Nodes send far more than a site does. | Central | Phase 3 |
| Can the team's spending limit be raised to cover all four servers? | Central | Phase 3 |
| Can the two Media Nodes be kept on different hosts, and what throughput limit does each size get? | Atlas | Phase 3 |
| Can Flock's servers be kept from being moved to another host during calls? | Atlas | Phase 3 |
