# Joins failing

At least 5 joins, and at least 10% of them, failed on one gateway in 15 minutes because of Flock itself. People see that they cannot enter a call. An expired link, a full room or a ban does not count.

1. On the alerted host, run `journalctl -u flock-gateway --since "30 minutes ago" | grep join_failed` and read the `code`:
   - `control_unavailable`: Control did not answer. Run `sudo flockctl status` on the Control host and read `sudo flockctl logs control`.
   - `media_capacity`, `replacement_unavailable`, `fence_required`, `lease_expired`: no media Worker could take the call. Check `curl -s http://127.0.0.1:7880/health` for `workers`. Look for Workers that died in `sudo flockctl logs gateway`.
   - `metering_unavailable`: the gateway cannot store usage. Check the free disk space with `df -h`.
   - `internal_error`: a bug. Read `message`.
2. If only one Media Node fails, run `sudo flockctl node drain <name>` on Control. New calls go to other nodes.
3. Restart the gateway only when calls on it are already broken, because a restart cuts them off: `sudo systemctl restart flock-gateway`.
4. If it started after an upgrade, run `sudo flockctl rollback`. This also cuts off calls.
