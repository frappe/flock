# Flock unreachable

Beacon asked `https://flock.frappe.cloud/v1/health` from outside for 3 minutes and got no good answer. The detail of the alert shows the error or the status. Apps cannot start calls or let new people in. Without Control, calls that already run end within minutes.

1. Run `curl -i https://flock.frappe.cloud/v1/health`.
   - No answer or a TLS error: check that the host is up, its DNS record, and its certificate with `sudo certbot certificates`. On a Pilot bench, Pilot manages the certificate.
   - `502`: the gateway is down. Read `sudo flockctl logs gateway`. On a Pilot bench, Frappe's web server is down.
   - `503` with `"unavailable"`: the gateway runs, but Control or its database does not answer.
   - `503` with `"control_unavailable"`: only on a Pilot bench. The gateway is down.
   - `500`: only on a Pilot bench. Frappe failed before it reached the gateway, usually because the database is down.
   - `404`: this release of Flock is too old to have the check, or the address belongs to a Media Node.
2. Run `sudo flockctl status` on the Control host, or `pilot processes ls` on a Pilot bench.
3. Read `sudo flockctl logs control`. If it cannot reach its database, read `sudo flockctl logs mariadb` and check the free disk space with `df -h`. On a Pilot bench, read `flock_control-internal.log`, `flock_control-gateway.log` and `web.log` in the bench's `logs` folder.
4. Restart what stopped, for example `sudo systemctl restart flock-control`, or `pilot processes restart flock_control`.
5. If it started after an upgrade, run `sudo flockctl rollback`. On a host that also runs calls, this cuts them off.
6. Post an update, because every app that uses Flock is affected.
