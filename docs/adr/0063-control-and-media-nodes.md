---
status: accepted
---

# Run one control site and separate media nodes

`deploy/install.sh` puts Control, MariaDB, the gateway, Tern and every worker on one host. That host is a single point of failure, cannot grow, and ends every call when it is upgraded. The [specification](../specs/spec.md) already calls for separate media VMs and a separate TURN pool. The rest of FC v2 works this way too: Grove and Cargo are each one Frappe site that manages separate serving machines.

Hosted Flock becomes one Control site that manages Media Nodes and Tern Nodes, all of them servers in Frappe Cloud. Central creates them and Atlas runs them. The [plan](../specs/multi-node-deployment.md) has the phases.

| Server | Runs | Public |
|---|---|---|
| Control (1) | Frappe site, MariaDB, Redis, API gateway, recorder, transcription workers | HTTPS for `flock.frappe.cloud` |
| Media Node (2 to start) | Gateway, mediasoup Workers, caption workers | HTTPS signaling, media over UDP and TCP |
| Tern Node (1 to start) | coturn and its health endpoint | TURN over UDP, TCP and TLS on 443 |

## Decisions

- **Control stays authoritative and is not in the media path.** Nodes keep today's grant, lease and fencing protocol. This differs from Grove, whose gateways keep serving on the last state they were given: Flock renews leases and grants constantly, because removal and suspension must reach running calls. If Control stops, no one can join and running calls end within minutes. Control therefore runs in the same region as its nodes.
- **One Media Node per Media Session.** Control picks the node when it issues the session's first grant: active, recently heard from, least loaded. The session keeps that node until every lease on it has ended; the next grant may then choose another. Two nodes never share a session. The existing Execution Assignment already refuses a second owner until the first one's lease expires, so a wrong choice fails closed. Spreading one room over several nodes stays out of scope.
- **The grant names the node.** `/v1/grants` returns `signaling_url`. Applications keep one Flock URL for their backend and never choose a node. A fresh grant may name a different node, so clients take the URL from each grant instead of keeping the first one.
- **The API gateway is the existing gateway without media Workers.** It serves `/v1/*` at `flock.frappe.cloud`, so Suite and Suite Cloud keep their URL and credentials. It also runs the jobs that must have one owner: transcription and recording maintenance, and recording usage.
- **Each node has its own secret.** Control stores only a hash. A node may act only on sessions assigned to it. This replaces the fleet secret, which gives every holder full access to Control.
- **Nodes reach Control over the region's private network.** Control's internal API listens on its private address, and its firewall admits only registered nodes. It is never public: Control refuses to start on an address that is neither loopback nor private. Traffic is plain HTTP, because the region's network is already encrypted between servers.
- **Speech needs no machine of its own.** Pathway does the recognition ([ADR 0058](0058-hosted-captions-connect-on-speech.md)). Caption workers run beside the gateway they take audio from. They use their node's secret, and Control gives each node its own pool, because another node's worker cannot reach that audio. Transcription workers read stored audio from Control, so they run beside it.
- **The recorder runs on the Control VM.** It joins calls over the network like any receiver, and Control and the API gateway read its files from the same disk, so no shared storage is needed. It runs under a CPU and memory limit so that a recording cannot starve Control. If recordings outgrow the VM, the recorder moves out and object storage becomes necessary.
- **Hosted Control is a server made from Central's nightly Frappe image, and Pilot runs its site.** The nightly image tracks Frappe `develop`, now version 17, which Flock already needs. That gives it Desk for operating nodes, and Pilot's updates and off-host backups, like Cargo. The single-host installer stays for self-hosting and runs all roles on one machine. Pilot installs an app from the root of its repository, so the root has a `pyproject.toml` and a `flock_control` link to the app. Pilot's nginx sends every public request to Frappe and has no routes for apps, so a request hook passes `/v1/` on to the API gateway. Frappe runs jobs only once a day on a hosted site whose Desk nobody opens, and API calls do not count as use, so installing or migrating Flock turns that off (`dormant_days` is 0).
- **Media and Tern Nodes are servers made from the plain Ubuntu image.** They need UDP and their own ports, which a Frappe site cannot have.
- **Flock's servers belong to a Flock team in Central**, and are created with that team's API key, limited to servers. Central gives us permissions, billing and firewalls, as it gives any other team. Using Atlas directly would need a tenant and token of our own and would hide the servers from Central.
- **Flock keeps its own DNS zone.** Atlas publishes only a fixed list of service names. Node names under `flock.frappe.cloud` need no change in Central or Atlas.

## Accepted risks

- **No load test before launch.** Atlas may oversubscribe CPU, drops traffic above a VM's throughput limit instead of queueing it, and can move a VM to another host. Each can degrade calls. We accept this, watch event-loop lag and packet loss from the first call, and keep the old host ready to take traffic back.
- **Control and Tern each have one VM.** Losing Control ends calls; losing Tern drops the participants who need a relay. A second Tern Node is cheap and comes first. A standby for Control is separate work.
- **A failed node ends its calls for up to about a minute.** Its leases must expire before another node may take the session. Finch then reconnects with a fresh grant.

## Rejected

- **Media Nodes as Frappe sites:** a site is reached through an HTTP proxy, which cannot carry WebRTC media.
- **Pushing state to nodes as Grove does**, so calls outlive Control: removal and suspension could no longer be enforced on a node that has lost contact.
- **One Flock per region, as Cargo has:** projects, credentials and usage would be split across sites while there is only one region to serve.
- **A load balancer in front of the nodes:** it cannot know which node owns a room, and WebRTC media goes directly to the node anyway.

## Consequences

Nodes are upgraded one at a time by draining, so Control and nodes run different releases for a while. Changes to the internal API must work with the previous release; Control is upgraded first. The public API and SDK keep their alpha rules.

The API gateway and Tern get their own addresses, so hosted Flock no longer shares port 443 between signaling and TURN.
