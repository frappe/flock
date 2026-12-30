-- title: Joins failing
-- description: Flock turns people away from calls because of its own errors.
-- severity: High
-- resource_type: Flock Control, Flock Media Node
-- runbook_url: https://github.com/frappe/flock/blob/main/beacon/runbooks/flock-joins-failing.md
-- charts: flock-joins
-- interval: 60
-- pending_for: 120
-- resolve_after: 300
SELECT resource_id, '' AS alert_key, round(100 * failed / (failed + joined), 1) AS value,
       concat(toString(round(failed)), ' of ', toString(round(failed + joined)), ' joins failed in 15 min (limit 5 and 10%)') AS detail
FROM (
    SELECT resource_id, sumIf(increase, labels['result'] = 'failed') AS failed, sumIf(increase, labels['result'] = 'ok') AS joined
    FROM datum.counter_increase(metric = 'flock_joins_total', window = 900)
    WHERE startsWith(resource_id, 'flock:')
    GROUP BY resource_id
)
WHERE failed >= 5 AND failed * 10 >= failed + joined
