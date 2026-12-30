-- title: Event loop lag
-- resource_type: Flock Control, Flock Media Node
-- requires_metric: flock_event_loop_lag_seconds
-- section: Gateway
-- unit: ms
-- style: Line
-- is_key_chart: 1
-- sort_order: 40
SELECT toStartOfInterval(s.ts, toIntervalSecond({step:UInt32})) AS ts, concat('p', toString(round(toFloat64OrZero(s.labels['quantile']) * 100))) AS series, max(s.value) * 1000 AS value
FROM datum.samples AS s
WHERE s.metric = 'flock_event_loop_lag_seconds' AND s.resource_id = {resource_id:String} AND s.ts >= {start:DateTime64(3)} AND s.ts < {end:DateTime64(3)}
GROUP BY ts, series
ORDER BY ts, series
