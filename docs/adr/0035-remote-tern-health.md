# Run Tern on its own host behind a signed health endpoint

A gateway issues relay credentials only while Tern's allocation scanner is alive (ADR 0030), and it used to check that by reading the scanner's health file and process identities on the same machine. To run Tern on a separate host, that host now runs `scripts/turn-health-server.py`, which applies the same checks locally and returns how long the current heartbeat stays valid. Each reply is HMAC-SHA256 signed with the TURN shared secret and echoes the gateway's random nonce. With `TURN_HEALTH_URL` set, the gateway probes every 250 ms and treats Tern as ready until the time it sent the probe plus the remaining validity, capped at 2 s. A missing, failed, forged or replayed reply never extends readiness; an unreachable host lapses within one heartbeat window. `scripts/turn-host.sh` runs a Tern-only host, and `TURN_ALLOWED_PEER_IPS` limits relaying to the media hosts.

We considered trusting a remote Tern without a health check, which would issue credentials a dead scanner cannot expire, and querying coturn's own CLI from the gateway, which would expose the admin interface off-host.

## Consequences

Both hosts need the same TURN secret, which is still a 0600 file in each host's data directory. Counting validity from the probe's send time means network delay only shortens the window. The two hosts' clocks never need to agree. The health endpoint is plain HTTP: its replies carry no secret, but they reveal the relay generation. A gateway–Tern round trip near the 1 s scan-stall bound makes readiness flap, so keep Tern in the same region as its gateways.
