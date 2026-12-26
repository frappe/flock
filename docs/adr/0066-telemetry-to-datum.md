# 0066: Send telemetry to Datum

Frappe Cloud v2 components send metrics and logs to their region's Datum, and Beacon reads them for alerts and SLOs. Nothing collected Flock's `/metrics` or logs, so an operator learned about a failure from a user.

## Decision

- **Flock follows Beacon's telemetry contract.** Metric names use the `flock_` namespace and base units, so event-loop lag is in seconds. No project, room, participant or connection is a label.
- **Central will issue the tokens**, one for each machine, as it does for Grove. Flock Control will ask for them with resource IDs of the form `flock:<node>`. Atlas could issue them, but only for machines that are Atlas VMs.
- **The Datum agent will collect.** It reads `/metrics` over loopback and the journal at `warning` and higher. The gateway does not know Datum, and a self-hosted install sends nothing.
- **Each host installs the agent itself**, because Flock has no controller that reaches its hosts over SSH, as Atlas has. `FLOCK_DATUM_AGENT=1` turns it on. The installer runs Datum's own install script, pinned by commit and checksum, with Flock's role file. It refuses a host whose Vector belongs to something else, and after it is turned off it leaves Vector alone. One lock covers installing and stopping, so a run in progress cannot bring the agent back. A Pilot bench has no root, so the owner of that machine installs its agent.
- **The token is pulled every hour.** A Media Node asks Control, and Control's host asks its own Control app. Control gives a new token two days before the old one ends, so a host has two days to get it. Vector restarts only when the token or a setting changed.
- **One host is one resource.** A host with Control sends everything as `flock:control`, also its gateway's metrics. A failed agent never stops an installation, an upgrade or a rollback.
- **The role file is a list of what to send.** The contract asks for only what an alert, an SLO or an investigation reads. The rest stays on `/metrics`.
- **Joins are counted by who was at fault.** `failed` means Flock could not serve the join. `refused` is a grant, policy or limit doing its job, `retry` asks the client to try again, and `abandoned` means the client left first. Only `failed` counts against an SLO.
- **Loss is a count of streams, read from scores mediasoup already keeps.** Reading exact loss needs a stats call for every stream on every scrape. The threshold is the one the `media_loss` log uses (ADR 0060).
- **Under systemd, each log line carries a journal priority.** journald recorded every line as `info`, so a collector could not tell an error from a join. The check compares `JOURNAL_STREAM` with the actual output, because child processes inherit the variable.
- **Control sends what only it knows**, once a minute as `flock:control`: whether each Media Node's heartbeat is fresh, how recordings and transcripts ended, scheduled jobs that failed, and the age of its last backup. Pilot runs this from Frappe's scheduler, and `install.sh` from a systemd timer. Pilot reports failed site backups itself, so the backup age is sent only from an `install.sh` host.
- **Silence is not a failure.** A transcript with nobody speaking ends as `failed` for the app, even though its attempt completed. Telemetry calls it `no_audio`, so an alert on `failed` means recognition broke.
- **Control's errors go through Frappe's Error Log**, as in Central. The API only printed them, and a Pilot bench has no journal to collect. Each place in the code is recorded once a minute for each worker. Only the error's type and place are kept, because its message can hold a grant or a transcript.
- **A Media Node asks Control for its Datum token** with its own secret, through the internal `datum-token` call, so Central's credential stays on Control. A token lasts days and cannot be revoked, so Control keeps it only in Redis. No Media Node may use the name `control`.
- **A Tern Node has its own secret**, from `flockctl tern secret`. It opens one internal call, `tern-datum-token`, which answers only with that node's Datum token. The TURN secret could not serve for this: Control does not have it, and every Media Node does. Its resource ID is `flock:tern:<name>`, because a Media Node may have the same name. A retired Tern Node keeps its row, so that Beacon hears it is gone.
- **Tern counts its relay sessions from the scan it already makes** every 50 ms (ADR 0030), so nothing else reads coturn's CLI. The health server shows the count and its readiness at `/metrics`, only to its own host.
- **Control lists its machines for Beacon** at `/v1/beacon/resources`, because Beacon drops an alert for a resource it does not know. Each has the resource ID that its telemetry carries. A draining node still runs calls, so it is listed as `Active` and keeps its alerts. Beacon has its own token, which opens nothing else, and Control stores only its hash.

## Consequences

The three `flock_event_loop_lag*_ms` metrics are renamed to `*_seconds`. `/health` keeps milliseconds. `FLOCK_DATUM_AGENT` can be set on a Tern Node only once it runs a release that supports it, because the older installer refuses the setting and could not restore that release after a failed upgrade. On a host that runs every part of Flock, relay sessions are not sent. [ADR 0075](0075-alert-through-beacon.md) covers the alerts.
