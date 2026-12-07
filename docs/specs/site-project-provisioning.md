# Operator site/environment provisioning

This is a local Flock control-bench operation, adjacent to demo bootstrap.
It does not enroll a Suite site or read/write its configuration. Alpha/beta
bootstrap is unchanged. No provisioning HTTP route or whitelisted Frappe method
exists; backend credentials cannot create projects. `describe` returns public
mapping metadata and credential hash, never secret material or file contents.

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

A connection-scoped MariaDB named lock serializes each identity through commit and file publication (10-second bounded wait), immediately discarding any pre-lock transaction snapshot (`rollback`) after acquiring the lock since the CLI runs under `REPEATABLE READ`; existing project row locking coordinates credential rotation with project operations. DB connection death releases the named lock. The local function owns its transaction and must run on a dedicated connection, never inside an unrelated caller transaction.
