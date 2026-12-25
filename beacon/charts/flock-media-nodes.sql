-- title: Media Nodes
-- resource_type: Flock Control
-- requires_metric: flock_node_up
-- section: Control
-- unit:
-- style: Line
-- is_key_chart: 1
-- sort_order: 10
SELECT ts, series, max(nodes) AS value
FROM (
    SELECT toStartOfInterval(s.ts, toIntervalSecond({step:UInt32})) AS ts, if(s.value = 1, 'Up', 'Down') AS series, count() AS nodes
    FROM datum.samples AS s
    WHERE s.metric = 'flock_node_up' AND s.resource_id = {resource_id:String} AND s.ts >= {start:DateTime64(3)} AND s.ts < {end:DateTime64(3)}
    GROUP BY s.ts, series
)
GROUP BY ts, series
ORDER BY ts, series
