# 0066: Send telemetry to Datum

Frappe Cloud v2 components send metrics and logs to their region's Datum, and Beacon reads them for alerts and SLOs. Nothing collected Flock's `/metrics` or logs, so an operator learned about a failure from a user.

## Decision

- **Flock follows Beacon's telemetry contract.** Metric names use the `flock_` namespace and base units, so event-loop lag is in seconds. No project, room, participant or connection is a label.
- **Central will issue the tokens**, one for each machine, as it does for Grove. Flock Control will ask for them with resource IDs of the form `flock:<node>`. Atlas could issue them, but only for machines that are Atlas VMs.
- **The Datum agent will collect.** It reads `/metrics` over loopback and the journal at `warning` and higher. The gateway does not know Datum, and a self-hosted install sends nothing.
- **Joins are counted by who was at fault.** `failed` means Flock could not serve the join. `refused` is a grant, policy or limit doing its job, `retry` asks the client to try again, and `abandoned` means the client left first. Only `failed` counts against an SLO.
- **Loss is a count of streams, read from scores mediasoup already keeps.** Reading exact loss needs a stats call for every stream on every scrape. The threshold is the one the `media_loss` log uses (ADR 0060).
- **Under systemd, each log line carries a journal priority.** journald recorded every line as `info`, so a collector could not tell an error from a join. The check compares `JOURNAL_STREAM` with the actual output, because child processes inherit the variable.

## Consequences

The three `flock_event_loop_lag*_ms` metrics are renamed to `*_seconds`. `/health` keeps milliseconds. Control, Tern, the workers, the agent's role file and the Beacon rules come in later changes.
