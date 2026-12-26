# 0075: Alert through Beacon

Flock sends telemetry to Datum (ADR 0066), but nobody is told when something breaks.

## Decision

- **The definitions live here**, in `beacon/`, as in Atlas and Central. A metric and the alert that reads it change together. Beacon reads the folder when staff select Sync Definitions.
- **Each alert points to one fix.** High and Critical page a person and have a runbook in `beacon/runbooks/`. Medium links to `docs/runbooks/gateway-health.md`.
- **Only `flock:` senders count.** Any token in a region can send any metric name, and only the resource ID comes from the token.
- **Media Nodes are judged by Control**, from `flock_node_up`. A node that is down cannot report itself. A drained node does not alert.
- **Control is checked in two ways.** Its metrics come from its database, so they continue while its gateway is down. The gateway counts as silent only while the host's machine metrics arrive, so a stopped Datum agent does not look like an outage.
- **Beacon also asks Control from outside**, at `/v1/health`. Control's metrics come from its database, so they do not stop when its web server does. The route is public and passes through DNS, TLS and the gateway to Control and its database. It answers only `ok` or `unavailable`, and asks Control at most once every 5 seconds, so nobody can load Control with it. The gateway's own `/health` stays as it is, because load balancers and the installer read it, and it must not fail when only Control does.
- **Failing joins page through a rule, not through the SLO.** Beacon ignores a window with fewer than 100 events, also the 5 minute one. Flock has too few joins for that, so a full outage would page nobody. The SLO is 99.9% and only tracks the error budget. Each minute counts the joins of the minute before the last, so that late metrics are in and no join counts twice.
- **A scheduled job alerts after 75 minutes of failures.** One failure stays in the hourly count for up to 70 minutes, so a single one never alerts.
- **The SLO is not on the public status page** until its numbers are known to be right.
- **CI runs each query in ClickHouse** with Datum's own tables and views, on healthy and on failing data. A query that is wrong stops the whole sync in Beacon.

## Consequences

The limits are guesses until production data arrives. The rule file of the HTTP check names one address, Frappe Cloud's, because Beacon has no variable for it. Another operator adds their own HTTP rule in Beacon instead. When a whole host is down, both this check and `flock-control-silent` fire.

A failed upload of a backup raises no alert, because the age is that of the local file. A stopped Datum agent on a Media Node raises no alert, and neither does a full disk. A Tern Node sends its own telemetry, but only charts read it: `flock-relay-down` already pages from the gateways, which see what people see.
