# Relay down

A gateway got no answer from its Tern Node for over 3 minutes. People on networks that block direct media, such as office firewalls, cannot connect or lose sound and video. Others notice nothing.

1. See how many hosts alert. If all of them do, the Tern Node is down. If one does, look at that host and its network.
2. Check the relay. A restart cuts off the people who use it.
   - On a Tern Node, run `sudo flockctl status`. If `turn` is not healthy, read `sudo flockctl logs turn` and `sudo flockctl logs turn-health`, then run `sudo systemctl restart flock-turn flock-turn-health`.
   - On a host that runs every part of Flock, read `sudo flockctl logs turn`, then run `sudo systemctl restart flock-turn`. `curl -s http://127.0.0.1:7880/health` must show `"turnAvailable":true` again.
3. If Tern is healthy, check on the alerted host:
   - `TURN_HEALTH_URL` in `/etc/flock/flock.env` points to the Tern Node, and its firewall lets this host reach TCP 3480.
   - `/etc/flock/turn-secret` is the same as `/var/lib/flock/data/turn-secret` on the Tern Node.
4. If the Tern Node does not come back, install a new one. On each Media Node, update `FLOCK_TURN_DOMAIN` (and `TURN_URLS`, if set) and `TURN_HEALTH_URL` in `/etc/flock/flock.env`, and copy the new secret to `/etc/flock/turn-secret`. The gateway reads them only when it starts, so drain one node at a time, run `sudo systemctl restart flock-gateway` on it, and activate it again.
