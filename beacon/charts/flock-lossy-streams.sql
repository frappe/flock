-- title: Streams losing packets
-- resource_type: Flock Control, Flock Media Node
-- requires_metric: flock_publications_active
-- section: Calls
-- unit: %
-- style: Line
-- is_key_chart: 0
-- sort_order: 30
SELECT toStartOfInterval(s.ts, toIntervalSecond({step:UInt32})) AS ts, 'Losing packets' AS series,
       100 * sumIf(s.value, s.metric = 'flock_publications_degraded') / nullIf(sumIf(s.value, s.metric = 'flock_publications_active'), 0) AS value
FROM datum.samples AS s
WHERE s.metric IN ('flock_publications_active', 'flock_publications_degraded') AND s.resource_id = {resource_id:String} AND s.ts >= {start:DateTime64(3)} AND s.ts < {end:DateTime64(3)}
GROUP BY ts
ORDER BY ts
