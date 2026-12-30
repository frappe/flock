-- title: People and rooms
-- resource_type: Flock Control, Flock Media Node
-- requires_metric: flock_peers_active
-- section: Calls
-- unit:
-- style: Line
-- is_key_chart: 1
-- sort_order: 10
SELECT toStartOfInterval(s.ts, toIntervalSecond({step:UInt32})) AS ts, if(s.metric = 'flock_peers_active', 'People', 'Rooms') AS series, max(s.value) AS value
FROM datum.samples AS s
WHERE s.metric IN ('flock_peers_active', 'flock_rooms_active') AND s.resource_id = {resource_id:String} AND s.ts >= {start:DateTime64(3)} AND s.ts < {end:DateTime64(3)}
GROUP BY ts, series
ORDER BY ts, series
