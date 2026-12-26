-- title: Joins
-- resource_type: Flock Control, Flock Media Node
-- requires_metric: flock_joins_total
-- section: Calls
-- unit: /min
-- style: Line
-- is_key_chart: 1
-- sort_order: 20
SELECT toStartOfInterval(sample_ts, toIntervalSecond({step:UInt32})) AS ts, result AS series, sum(increase) * 60 / {step:UInt32} AS value
FROM (
    SELECT s.ts AS sample_ts, s.labels['result'] AS result, s.value - lagInFrame(s.value, 1, s.value) OVER w AS difference,
           if(difference < 0, s.value, difference) AS increase
    FROM datum.samples AS s
    WHERE s.metric = 'flock_joins_total' AND s.resource_id = {resource_id:String}
        AND s.ts >= {start:DateTime64(3)} - toIntervalSecond({step:UInt32}) AND s.ts < {end:DateTime64(3)}
    WINDOW w AS (PARTITION BY s.labels ORDER BY s.ts ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)
)
WHERE sample_ts >= {start:DateTime64(3)}
GROUP BY ts, series
ORDER BY ts, series
