-- title: Relay sessions
-- resource_type: Flock Tern Node
-- requires_metric: flock_tern_sessions
-- section: Relay
-- unit:
-- style: Line
-- is_key_chart: 1
-- sort_order: 10
SELECT toStartOfInterval(s.ts, toIntervalSecond({step:UInt32})) AS ts, 'Sessions' AS series, max(s.value) AS value
FROM datum.samples AS s
WHERE s.metric = 'flock_tern_sessions' AND s.resource_id = {resource_id:String} AND s.ts >= {start:DateTime64(3)} AND s.ts < {end:DateTime64(3)}
GROUP BY ts, series
ORDER BY ts, series
