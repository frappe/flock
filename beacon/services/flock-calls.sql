-- title: Calls
-- description: People can join calls.
-- scope: Region
-- slo_target: 99.9
-- show_on_status_page: 0
-- page_on_burn: 0
SELECT resource_id, toInt64(round(sumIf(increase, counted AND result = 'ok'))) AS good,
       toInt64(round(sumIf(increase, counted AND result IN ('ok', 'failed')))) AS valid, max(sample_ts) AS last_ts
FROM (
    SELECT s.resource_id AS resource_id, s.labels['result'] AS result, s.ts AS sample_ts,
           s.value - lagInFrame(s.value, 1, s.value) OVER w AS difference, if(difference < 0, s.value, difference) AS increase,
           s.ts >= toStartOfMinute(now()) - INTERVAL 2 MINUTE AND s.ts < toStartOfMinute(now()) - INTERVAL 1 MINUTE AS counted
    FROM datum.samples_recent AS s
    WHERE s.metric = 'flock_joins_total' AND startsWith(s.resource_id, 'flock:')
        AND s.ts > now() - INTERVAL 5 MINUTE AND s.ts <= now() + INTERVAL 1 MINUTE
    WINDOW w AS (PARTITION BY s.resource_id, s.labels ORDER BY s.ts ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)
)
GROUP BY resource_id
