-- title: Gateway overloaded
-- description: The gateway answers slowly. Joining and muting lag, and calls may drop if it gets worse.
-- severity: Medium
-- resource_type: Flock Control, Flock Media Node
-- runbook_url: https://github.com/frappe/flock/blob/main/docs/runbooks/gateway-health.md#key-alarms--thresholds
-- charts: flock-event-loop-lag, flock-people, flock-worker-cpu
-- interval: 60
-- pending_for: 300
-- resolve_after: 300
SELECT resource_id, '' AS alert_key, round(lag * 1000) AS value,
       concat('the event loop is ', toString(round(lag * 1000)), ' ms late (limit 100 ms)') AS detail
FROM (
    SELECT resource_id, median(value) AS lag
    FROM datum.samples_recent
    WHERE metric = 'flock_event_loop_lag_seconds' AND labels['quantile'] = '0.99' AND startsWith(resource_id, 'flock:')
        AND ts > now() - INTERVAL 5 MINUTE
    GROUP BY resource_id
    HAVING count() >= 5
)
WHERE lag > 0.1
