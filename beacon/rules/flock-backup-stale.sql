-- title: Flock backup too old
-- description: Flock Control has no recent database backup.
-- severity: High
-- resource_type: Flock Control
-- runbook_url: https://github.com/frappe/flock/blob/main/beacon/runbooks/flock-backup-stale.md
-- charts: flock-backup-age
-- interval: 900
-- pending_for: 900
-- resolve_after: 1800
SELECT resource_id, '' AS alert_key, value, concat('the newest backup is ', toString(round(value / 3600)), ' h old (limit 36 h)') AS detail
FROM datum.latest_value(metric = 'flock_backup_age_seconds', window = 10800)
WHERE resource_id = 'flock:control' AND value > 129600
