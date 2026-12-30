-- title: Media Node down
-- description: Control gets no heartbeat from an active Media Node. Its calls were cut off.
-- severity: Critical
-- resource_type: Flock Media Node
-- runbook_url: https://github.com/frappe/flock/blob/main/beacon/runbooks/flock-media-node-down.md
-- charts: flock-people
-- interval: 60
-- pending_for: 120
-- resolve_after: 120
WITH (
    SELECT max(ts) FROM datum.samples_recent
    WHERE metric = 'flock_recordings_finished_last_hour' AND resource_id = 'flock:control' AND ts > now() - INTERVAL 5 MINUTE
) AS snapshot
SELECT concat('flock:', node) AS resource_id, '' AS alert_key, toFloat64(minutes) AS value,
       if(minutes < 0, 'no heartbeat for over 2 h', concat('no heartbeat for ', toString(minutes), ' min')) AS detail
FROM (
    SELECT labels['node'] AS node,
           if(countIf(value = 1) = 0, -1, intDiv(dateDiff('second', maxIf(ts, value = 1), now()), 60)) AS minutes,
           countIf(ts = snapshot AND value = 0 AND labels['status'] = 'active') AS down
    FROM datum.samples_recent
    WHERE metric = 'flock_node_up' AND resource_id = 'flock:control' AND ts > now() - INTERVAL 2 HOUR
    GROUP BY node
)
WHERE down > 0
