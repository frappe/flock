# Flock backup too old

The newest backup of Flock Control's database is over 36 hours old. It should run each night at 02:00. Calls work, but a lost disk would lose the projects and usage since that backup. Before the first backup, the age counts from the installation. This alert is only for hosts that `install.sh` set up.

1. Read `journalctl -u flock-backup --since "3 days ago"`.
2. Check the free disk space with `df -h /var/lib/flock`.
3. Run `sudo flockctl backup`. It must end without an error.
4. If the upload fails, check `FLOCK_BACKUP_UPLOAD_CMD` in `/etc/flock/flock.env` and its credentials. A failed upload alone never raises this alert, because the age is that of the local file.
5. Check that `systemctl list-timers flock-backup.timer` shows a next run. If not, run `sudo systemctl enable --now flock-backup.timer`.

The alert ends within an hour. See [backup and restore](../../docs/runbooks/backup-and-restore.md).
