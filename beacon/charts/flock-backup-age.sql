-- title: Age of the newest backup
-- resource_type: Flock Control
-- requires_metric: flock_backup_age_seconds
-- section: Control
-- unit: h
-- style: Line
-- is_key_chart: 0
-- sort_order: 40
SELECT toStartOfInterval(s.ts, toIntervalSecond({step:UInt32})) AS ts, 'Backup' AS series, max(s.value) / 3600 AS value
FROM datum.samples AS s
WHERE s.metric = 'flock_backup_age_seconds' AND s.resource_id = {resource_id:String} AND s.ts >= {start:DateTime64(3)} AND s.ts < {end:DateTime64(3)}
GROUP BY ts, series
ORDER BY ts, series
