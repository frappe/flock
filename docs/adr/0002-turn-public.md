# Native TURN and public development profile

Run pinned stock coturn in user space with authenticated UDP allocations accessible over UDP, TCP and TLS, bounded quotas, and an explicit SFU peer address exception to the deny rules. The loopback exception is local-only and peer allow rules constrain IP but leave UDP ports unrestricted. The public synthetic demo uses a temporary HTTPS/WSS tunnel for signaling only, requires port-preserving NAT for relay traffic and independently trusted TURN TLS, and needs off-machine media testing to qualify external reachability.

## Relay address

coturn 4.19.2 reads `0.0.0.0` as the private half of `external-ip` as two rules: allow every peer, and turn the public address into `0.0.0.0`, which it then refuses. A relay configured that way reaches any address except the media server on its own host. `configure-turn.mjs` therefore binds the relay to a real address of the host, by default the one on its route to `PUBLIC_IP`, while the listeners stay on `0.0.0.0` so that nginx can pass TLS from 443. `TURN_RELAY_IP` overrides it.

coturn sees a peer at `PUBLIC_IP` under the host's private address, so that address is allowed too, but only when `PUBLIC_IP` is itself an allowed peer. A relay with its media on other hosts cannot reach its own.

Every start of `flock-turn` asks the running relay for a permission towards each allowed peer and towards an unused address (`scripts/check-turn-relay.py`). A wrong answer stops the unit, so `/health` reports `turnAvailable: false` and an upgrade fails instead of handing out a relay that carries nothing or reaches too much. The check asks only coturn, so it does not show whether the network lets the traffic through.
