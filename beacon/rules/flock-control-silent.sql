-- title: Flock Control stopped reporting
-- description: Flock Control or its gateway sends no metrics. New calls may not start, and other Flock alerts may not fire.
-- severity: Critical
-- resource_type: Flock Control
-- runbook_url: https://github.com/frappe/flock/blob/main/beacon/runbooks/flock-control-silent.md
-- charts: flock-media-nodes
-- interval: 60
-- pending_for: 60
-- resolve_after: 120
SELECT 'flock:control' AS resource_id, alert_key, toFloat64(age) AS value,
       concat(if(alert_key = 'control', 'no metrics from Control for ', 'no metrics from its gateway for '),
              toString(intDiv(age, 60)), ' min (limit 5 min)') AS detail
FROM (
    SELECT 'control' AS alert_key, dateDiff('second', max(ts), now()) AS age, count() AS samples
    FROM datum.samples
    WHERE resource_id = 'flock:control' AND metric = 'flock_recordings_finished_last_hour' AND ts > now() - INTERVAL 14 DAY
    UNION ALL
    SELECT 'gateway', dateDiff('second', maxIf(ts, metric = 'flock_metering_spool_alive'), now()),
           if(maxIf(ts, metric = 'system_boot_time_seconds') > now() - INTERVAL 3 MINUTE, countIf(metric = 'flock_metering_spool_alive'), 0)
    FROM datum.samples
    WHERE resource_id = 'flock:control' AND metric IN ('flock_metering_spool_alive', 'system_boot_time_seconds')
        AND ts > now() - INTERVAL 14 DAY
)
WHERE samples > 0 AND age > 300
