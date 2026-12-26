-- title: Media Worker CPU
-- resource_type: Flock Control, Flock Media Node
-- requires_metric: flock_worker_cpu_percent
-- section: Gateway
-- unit: %
-- style: Line
-- is_key_chart: 0
-- sort_order: 50
SELECT toStartOfInterval(s.ts, toIntervalSecond({step:UInt32})) AS ts, if(n = 1, 'Average', 'Busiest') AS series,
       if(n = 1, avg(s.value), max(s.value)) AS value
FROM datum.samples AS s
ARRAY JOIN [1, 2] AS n
WHERE s.metric = 'flock_worker_cpu_percent' AND s.resource_id = {resource_id:String} AND s.ts >= {start:DateTime64(3)} AND s.ts < {end:DateTime64(3)}
GROUP BY ts, n
ORDER BY ts, series
