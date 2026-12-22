# Site/environment provisioning

Two callers provision site projects: a local operator through the control-bench
CLI, and Suite Cloud through the provisioning API (ADR 0042). Both share one
implementation, identity rules, receipts and locking. Neither enrolls a Suite site
or reads/writes its configuration. Alpha/beta bootstrap is unchanged. There is no
whitelisted Frappe method, and backend credentials cannot create projects.
`describe` returns public mapping metadata and credential hash, never secret
material or file contents.

Use the app's installed bench interpreter from its sites directory, or the local
wrapper below. The control site is selected with `--control-site` (default
`control.localhost`); this selects the Flock database, not a Suite site.

```sh
./scripts/control-bench.sh provision bootstrap \
  --site-uuid <canonical-v4-site-uuid> --environment production \
  --identity-confirmed --operation-id initial \
  --hostname meet.example --label 'Internal site' \
  --output-dir /operator/private/flock --output-name backend.json
./scripts/control-bench.sh provision describe \
  --site-uuid <canonical-v4-site-uuid> --environment production
```

The operator establishes and retains the stable site UUID outside this tool.
`--identity-confirmed` attests that this is the intended original installation
and environment, not an unreviewed copy. Before bootstrapping a clone, assign a
new site UUID or a distinct environment. Production and staging must use distinct
environment identities. The service cannot detect two machines intentionally
presenting identical operator identity; never copy production identity/config
into a clone and then attest it. Hostname and label are mutable metadata, not
identity. Environment is a canonical lowercase slug (1–48 characters); UUID is
canonical lowercase v4. Hostname is bounded lowercase DNS-like metadata without
scheme/path; label is at most 120 characters without controls. Operation IDs are
1–80 lowercase ASCII letters/digits/underscore/hyphen. No caller chooses the opaque Project.

The output directory must be absolute, owner-owned and mode 0700. Missing
components are created privately; all path components are opened without
following symlinks. Dot/empty/traversal components are rejected. Output name is
one bounded basename. Existing files, hardlinks or symlinks are never replaced.
A staged owner-readable 0600 file is fsynced, then DB state commits, then the file
is atomically linked without clobber and the directory fsynced. Output contains
only existing backend config shape `{id, secret}`. CLI stdout contains a public
receipt only; do not print/cat the private file or place it in source, browser
boot payloads, logs or diagnostics. The operator must select an untracked private
location and securely install it in the future authorized server adapter.

## Repeat, recovery and revocation

Repeat bootstrap returns the same project/current active credential hash with
`output_state=not_replayed`, and can update hostname/label. It neither reads nor
recreates credential files, even if an output path is supplied. A replay is not
proof that output still exists. Preserve the private file securely. Only hashes
are stored in MariaDB; there is no encrypted plaintext replay store.

For a lost file or ambiguous publication outcome, first `describe`. Explicitly
rotate using a new operation ID, the observed current credential hash, and a
fresh unused output filename. Rotation atomically revokes every existing
active/rotating key for that project and inserts one fresh active key. It has
no overlap window: coordinate server cutover. A concurrent stale compare fails.

```sh
./scripts/control-bench.sh provision rotate \
  --site-uuid <canonical-v4-site-uuid> --environment production \
  --identity-confirmed --operation-id recovery-1 \
  --expected-credential <observed-current-credential-hash> \
  --output-dir /operator/private/flock --output-name backend-recovery-1.json
./scripts/control-bench.sh provision revoke \
  --site-uuid <canonical-v4-site-uuid> --environment production
```

Revoke is idempotent and terminal for those keys. Bootstrap/replay cannot
reactivate them. Explicit new rotation may replace revoked credentials on an
active project, but cannot reactivate a revoked/inactive Project. Replaying an
old operation after its key was revoked fails. Changed rotate/expected-key
parameters on a retained operation ID conflict. Revocation denies future backend
authentication (already authenticated in-flight requests may complete); it does not itself end existing media sessions or invalidate
already issued participant grants. Use existing session end/moderation for that.

The database transaction owns Project, mapping, credential hashes and operation
receipt. A failure before commit rolls them all back and removes the staged
file. A commit error may have an ambiguous database outcome; query `describe`
and follow explicit recovery. A failure/crash after commit may leave a usable
final file, no final file, or a private `.pending-*` artifact. Inspect file
presence privately; repeat does not export that artifact. If output is lost,
rotate explicitly. The mapping survives; no disabled placeholder project or
silent second active key is created. After a crash the operator may remove
private pending artifacts when no provisioning process is running. Database and
filesystem are not one atomic transaction; backups/restores and malicious local
operators remain administrative responsibilities.

## Storage and locking

Additive DocTypes: `Site Project` has primary name SHA-256 of canonical
`[site_uuid, environment]`, immutable identity fields, unique `(site_uuid, environment)` and Project link,
hostname/label and current credential hash. `Provisioning Receipt` has primary
name SHA-256 of `[mapping, operation_id]`, unique `(mapping, operation_id)`, Project,
request digest and credential hash. Existing Project and Backend Credential
meaning is unchanged. No plaintext secret field was added.

A connection-scoped MariaDB named lock serializes each identity through commit
and file publication (10-second bounded wait), immediately discarding any
pre-lock transaction snapshot (`rollback`) after acquiring the lock since the
CLI runs under `REPEATABLE READ`; existing project row locking
coordinates credential rotation with project operations. DB connection death
releases the named lock. The local function owns its transaction and must run
on a dedicated connection, never inside an unrelated caller transaction.

## Provisioning API

Suite Cloud calls the gateway with its provisioner token. Each route is
`POST`, takes a JSON body and answers with `Cache-Control: no-store`:

| Route | Body | Result |
|---|---|---|
| `/v1/provisioning/bootstrap` | `site_uuid`, `environment`, `operation_id`, `identity_confirmed`, optional `hostname`, `label` | `project`, `credential_hash`, `output_state`; `credential: {id, secret}` only when `created` |
| `/v1/provisioning/rotate` | as bootstrap, plus `expected_credential` | as bootstrap |
| `/v1/provisioning/describe` | `site_uuid`, `environment` | public mapping metadata |
| `/v1/provisioning/revoke` | `site_uuid`, `environment` | `status: credentials_revoked` |
| `/v1/provisioning/suspend` | `site_uuid`, `environment` | `project`, `status: suspended` |
| `/v1/provisioning/resume` | `site_uuid`, `environment` | `project`, `status: active` |
| `/v1/provisioning/archive` | `site_uuid`, `environment` | `project`, `status: archived` |
| `/v1/provisioning/limits` | `site_uuid`, `environment`, `limits` (`max_room_participants`, `max_concurrent_connections`, `max_turn_allocations`, `max_concurrent_recordings`, `monthly_budget_minutes`, `monthly_speech_minutes`, `budget_alert_percent`) | `project`, `limits` |
| `/v1/provisioning/ping` | none | `provisioner` |

```sh
curl -X POST https://flock.example/v1/provisioning/bootstrap \
  -H "Authorization: Bearer $FLOCK_PROVISIONER_TOKEN" \
  -d '{"site_uuid":"<uuid>","environment":"production","operation_id":"initial","identity_confirmed":true}'
```

Suspending a project keeps its credential valid but refuses every backend call with
`project_suspended`, so the site can tell a suspension from a bad key. Calls in progress
end when their authority expires, within 5 minutes, because renewals are refused too.
Resume makes it active again. Archive is terminal: it revokes the credentials, and resume,
suspend and rotate are refused afterwards. Repeating an action is a no-op. A suspended
project can still be rotated and have its `/v1/provisioning/limits` updated (archived
projects cannot). Per-project limits (`max_room_participants`, `max_concurrent_connections`,
`max_turn_allocations`, `max_concurrent_recordings`, `monthly_budget_minutes`,
`budget_alert_percent`) refuse only new joins or recording starts; running calls, renewals,
and recovery rejoins for an existing participant in an active session are never cut off.
Monthly budget enforcement reads measured `connected_milliseconds` for the current open
UTC month from `tabUsage Ledger Entry` (open months are never archived by finalized retention).

`monthly_speech_minutes` is the exception that reaches running calls. It counts measured
`caption` and `transcription` samples together for the current UTC month. Once used up, new
captions and transcripts are refused with `project_speech_limit` and running captions stop;
the call, video recording and transcripts already being captured continue. 0 falls back to
the host's `FLOCK_PROJECT_SPEECH_MINUTES`, or to no limit when that is unset; -1 is unlimited whatever
the host default is. See ADR 0059.

The secret appears in exactly one response, the one that created it. Repeat and
recovery follow the CLI rules above: a retried `operation_id` answers
`not_replayed` without a secret, so a lost response is recovered with `describe`
and an explicit `rotate`. Fields outside each route's body column are refused.
The API waits at most 3 s for a site's lock, below the gateway's default 5 s
control timeout, so a contended site answers `provisioning_busy` instead of
committing after the caller gave up. Control logs only the
exception location for provisioning failures, never the request or exception text.

Provisioner tokens start with `flpv_`. Control keeps only their SHA-256 in
`$FLOCK_DATA_DIR/provisioners.json` (mode 0600), keyed by provisioner identity.
Tokens are separate from backend credentials and the fleet secret, which are
both refused. A provisioner can provision any site; it cannot issue grants or
act as a project. Issue and revoke one on the control host:

```sh
./scripts/control-bench.sh provision provisioner-issue --provisioner suite-cloud \
  --output-dir /operator/private/flock --output-name suite-cloud.json
./scripts/control-bench.sh provision provisioner-revoke --provisioner suite-cloud
```

Issuing again replaces that identity's token immediately. The token file follows
the same private no-clobber rules as backend credential output.
