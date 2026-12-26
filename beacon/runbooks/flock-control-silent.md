# Flock Control stopped reporting

- `control`: Flock Control sent no metrics for 5 minutes. Control is down, or only its telemetry is. The other alerts about Control and its Media Nodes cannot fire.
- `gateway`: the host of Control still reports, but its gateway does not. Apps cannot start new calls. On a host that runs every part of Flock, the calls on it were cut off too.

This alert does not see Control's web server alone. The metrics come from a separate job, so they continue while `flock-control` is down. [Flock unreachable](flock-control-unreachable.md) covers that.

1. Run `sudo flockctl status` on the Control host, or `pilot processes ls` on a Pilot bench.
2. If `control` or `gateway` is not healthy, read `sudo flockctl logs control` and `sudo flockctl logs gateway`. Start with Control, because the gateway needs it.
3. If MariaDB or Redis is not active, read its log and check the free disk space with `df -h`.
4. Restart what stopped, for example `sudo systemctl restart flock-control flock-gateway`, or `pilot processes restart flock_control`.
5. If everything is healthy, only the telemetry broke:
   - Run `sudo flockctl telemetry` and look for `telemetry_push_failed`. On a Pilot bench, check that the scheduler runs, because it sends the metrics.
   - A refused token points to Central or to `/etc/flock/central-token`. A timeout points to Datum.
   - For `gateway`, read `journalctl -u vector`.
6. If telemetry was turned off on purpose, turn off monitoring of `flock:control` in Beacon.
