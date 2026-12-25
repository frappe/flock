-- title: Scheduled jobs failing
-- description: A scheduled job on Flock Control keeps failing.
-- severity: Medium
-- resource_type: Flock Control
-- runbook_url: https://github.com/frappe/flock/blob/main/docs/runbooks/gateway-health.md#metrics-from-control
-- charts: flock-media-nodes
-- interval: 300
-- pending_for: 4500
-- resolve_after: 900
SELECT 'flock:control' AS resource_id, job AS alert_key, failed AS value, concat(job, ' failed ', toString(failed), ' times in 1 h') AS detail
FROM (
    SELECT labels['job'] AS job, max(value) AS failed
    FROM datum.samples_recent
    WHERE metric = 'flock_scheduled_jobs_failed_last_hour' AND resource_id = 'flock:control' AND ts > now() - INTERVAL 10 MINUTE
    GROUP BY job
)
