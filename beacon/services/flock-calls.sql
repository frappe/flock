-- title: Calls
-- description: People can join calls.
-- scope: Region
-- slo_target: 99.9
-- show_on_status_page: 0
-- page_on_burn: 0
SELECT resource_id, toInt64(joined) AS good, toInt64(joined + failed) AS valid, last_ts
FROM (
    SELECT resource_id, sumIf(increase, labels['result'] = 'ok') AS joined, sumIf(increase, labels['result'] = 'failed') AS failed
    FROM datum.counter_increase(metric = 'flock_joins_total', window = 180)
    WHERE startsWith(resource_id, 'flock:')
    GROUP BY resource_id
) AS joins
INNER JOIN (
    SELECT resource_id, max(ts) AS last_ts
    FROM datum.samples_recent
    WHERE metric = 'flock_joins_total' AND ts > now() - INTERVAL 3 MINUTE
    GROUP BY resource_id
) AS seen USING (resource_id)
