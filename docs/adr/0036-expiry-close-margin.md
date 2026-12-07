# Dispatch expiry closes 500 ms ahead of the Worker stop margin

ADR 0029 dispatched each expiry close 75 ms before its conservative deadline and let the supervisor stop the Worker 20 ms before it, leaving 55 ms for the gateway to close the resource and confirm it over the Worker channel. A 25-person room exceeded that: one participant's grant expired while the gateway's event loop was briefly busy, and the supervisor stopped the Worker and every participant on it. Closes are now dispatched 500 ms before the conservative deadline, so only a gateway stalled for about half a second loses its Worker, and the supervisor's stop margin and heartbeat bounds are unchanged.

We considered stopping only the late resource instead of the Worker, which the supervisor cannot do from outside the process, and scaling the margin with room size, which would still fail on a stall unrelated to room size.

## Consequences

Media for an expiring authority or lease ends about 0.5 s earlier than before. Clients renew at least 30 s ahead and native leases last 60 s, so live calls are unaffected, but a deadline less than 500 ms away is now refused as already expired.
