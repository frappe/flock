-- title: Transcripts finished in the last hour
-- resource_type: Flock Control
-- requires_metric: flock_transcripts_finished_last_hour
-- section: Control
-- unit:
-- style: Line
-- is_key_chart: 0
-- sort_order: 30
SELECT toStartOfInterval(s.ts, toIntervalSecond({step:UInt32})) AS ts, s.labels['outcome'] AS series, max(s.value) AS value
FROM datum.samples AS s
WHERE s.metric = 'flock_transcripts_finished_last_hour' AND s.resource_id = {resource_id:String} AND s.ts >= {start:DateTime64(3)} AND s.ts < {end:DateTime64(3)}
GROUP BY ts, series
ORDER BY ts, series
