# Control Database Backup & Restore Runbook

This runbook covers encrypted daily backups, off-machine MariaDB binary log archiving, and clean-host restore for the Flock control app.

## What is backed up

`flockctl backup` writes an authenticated AES-256-CBC + Encrypt-then-MAC HMAC-SHA256 (`FLOCKAE1`, PBKDF2 200k iterations, domain-separated encryption and MAC keys bound to artifact type and binlog filename) encrypted archive (`flock-backup-<timestamp>.tar.gz.enc`) containing:

- Consistent MariaDB dump of the control site database (`--single-transaction --master-data=2 --flush-logs`), including all `Project` records and `Backend Credential` SHA-256 hashes.
- `control.localhost/site_config.json` (`db_name`, `db_password`, `encryption_key`).
- Internal service state from `/var/lib/flock/data` (`fleet-secret`, `provisioners.json`, `metering-operators.json`).
- Non-secret project label-to-UUID mappings from `/var/lib/flock/credentials/.identity/`.
- `manifest.json` with the exact `binlog_file` and `binlog_pos` recorded at dump start.

**Excluded by design:** plaintext client credential files (`/var/lib/flock/credentials/*.json`), `/etc/flock/mariadb-root-password`, and `/etc/flock/backup-key`. Because `Backend Credential` stores only SHA-256 hashes and every archive and binlog is encrypted with `/etc/flock/backup-key`, off-machine backups contain no readable credentials.

## Schedule and off-machine upload

`deploy/install.sh` enables:

- `flock-backup.timer` — daily at `02:00` (`RandomizedDelaySec=15m`, `Persistent=true`).
- `flock-binlog-archive.timer` — every 5 minutes (`flockctl binlog-archive --flush`).

Configure `FLOCK_BACKUP_UPLOAD_CMD` in `/etc/flock/flock.env` to ship every encrypted backup and binlog off the host, for example:

```sh
FLOCK_BACKUP_UPLOAD_CMD='aws s3 cp "$1" "s3://flock-backups-prod/$2"'
```

Store `/etc/flock/backup-key` in your secret manager (separate from the backup bucket). Local copies expire after `FLOCK_BACKUP_RETENTION_DAYS` (default `35`).

## Clean-host restore

1. Provision a clean Ubuntu 24.04 host, configure `/etc/flock/flock.env`, copy `/etc/flock/stt-key` if you use live captions (neither file is in the backup), and run `sudo deploy/install.sh`.
2. Copy the saved backup encryption key to `/etc/flock/backup-key` (`chmod 600`, `root:root`).
3. Download the latest `flock-backup-*.tar.gz.enc` and the `binlogs/` directory from off-machine storage to a local `0700` directory.
4. Run the restore:

   ```sh
   sudo flockctl restore /root/restore/flock-backup-YYYYMMDDTHHMMSSZ.tar.gz.enc \
     --binlog-dir /root/restore/binlogs
   ```

   `flockctl restore` verifies archive and binlog MACs and binlog sequence continuity before stopping services or dropping the database, extracts only allowlisted regular files, replays SQL and binlogs in MariaDB `--sandbox` mode, restores site config and service state as `flock`, runs `flockctl migrate`, starts `flock.target`, and waits until both control and gateway are healthy.

   To restore a pre-MAC legacy archive (`Salted__` header), pass `--allow-unauthenticated-legacy` explicitly and run `sudo flockctl backup` immediately after upgrading so fresh authenticated recovery points exist.

5. Verify:
   - `sudo flockctl status` reports all services active and `control` + `gateway` healthy.
   - `sudo flockctl project describe <label>` returns the restored projects.
   - Existing Suite sites can call `/v1/sessions/ensure` and `/v1/grants` with their existing Bearer secret without re-provisioning.
