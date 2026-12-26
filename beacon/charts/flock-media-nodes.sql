-- title: Media Nodes
-- resource_type: Flock Control
-- requires_metric: flock_node_up
-- section: Control
-- unit:
-- style: Line
-- is_key_chart: 1
-- sort_order: 10
SELECT toStartOfInterval(sample_ts, toIntervalSecond({step:UInt32})) AS ts, if(n = 1, 'Up', 'Down') AS series,
       if(n = 1, min(up), max(down)) AS value
FROM (
    SELECT s.ts AS sample_ts, countIf(s.value = 1) AS up, countIf(s.value = 0 AND s.labels['status'] = 'active') AS down
    FROM datum.samples AS s
    WHERE s.metric = 'flock_node_up' AND s.resource_id = {resource_id:String} AND s.ts >= {start:DateTime64(3)} AND s.ts < {end:DateTime64(3)}
    GROUP BY s.ts
)
ARRAY JOIN [1, 2] AS n
GROUP BY ts, n
ORDER BY ts, series
