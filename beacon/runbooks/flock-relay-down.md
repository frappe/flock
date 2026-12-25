# Relay down

A gateway got no answer from its Tern Node for over 3 minutes. People on networks that block direct media, such as office firewalls, cannot connect or lose sound and video. Others notice nothing.

1. See how many hosts alert. If all of them do, the Tern Node is down. If one does, look at that host and its network.
2. On the Tern Node, or on a host that runs every part of Flock, run `sudo flockctl status`. If `turn` does not answer, read `sudo flockctl logs turn` and `sudo flockctl logs turn-health`, then run `sudo systemctl restart flock-turn flock-turn-health`. This drops the calls that use the relay.
3. If Tern is healthy, check on the alerted host:
   - `TURN_HEALTH_URL` in `/etc/flock/flock.env` points to the Tern Node, and its firewall lets this host reach TCP 3480.
   - `/etc/flock/turn-secret` is the same as `/var/lib/flock/data/turn-secret` on the Tern Node.
4. If the Tern Node does not come back, install a new one and update `TURN_URLS`, `TURN_HEALTH_URL` and the secret on each Media Node.
