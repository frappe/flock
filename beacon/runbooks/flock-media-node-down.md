# Media Node down

Flock Control got no heartbeat from an active Media Node for over 2 minutes. The calls on it were cut off. Their people reconnect to another active Media Node, if one is left. When none is left, nobody can join a call.

The alert is on the Media Node. A node that was drained first does not alert.

1. On the Control host, run `sudo flockctl node list`, or `pilot frappe flock node list` on a Pilot bench. Check that another node is `Active` with a fresh `heartbeat_at`. If not, this is an outage: go on at once and post an update.
2. If every node went down together, check Control and the private network between the hosts first.
3. Open a shell on the Media Node and run `sudo flockctl status`. If the machine does not answer, restart it from its provider.
4. If the gateway is not active, read `sudo flockctl logs gateway`, then run `sudo systemctl restart flock-gateway`.
5. If the gateway runs but Control is `not answering`, check `CONTROL_URL` in `/etc/flock/flock.env`, the firewall for TCP 8020 on Control, and `/etc/flock/node-secret`.
6. If the machine does not come back, run `sudo flockctl node drain <name>` on Control. Run `sudo flockctl node retire <name>` when it is gone for good. Both stop the alert.
