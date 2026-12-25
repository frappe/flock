-- title: Recordings or transcripts failing
-- description: Recordings or transcripts end without a file.
-- severity: Medium
-- resource_type: Flock Control
-- runbook_url: https://github.com/frappe/flock/blob/main/docs/runbooks/gateway-health.md#metrics-from-control
-- charts: flock-recordings, flock-transcripts
-- interval: 300
-- pending_for: 300
-- resolve_after: 900
WITH (
    SELECT max(ts) FROM datum.samples_recent
    WHERE metric = 'flock_recordings_finished_last_hour' AND resource_id = 'flock:control' AND ts > now() - INTERVAL 5 MINUTE
) AS snapshot
SELECT 'flock:control' AS resource_id, kind AS alert_key, failed AS value,
       concat(toString(failed), ' of ', toString(finished), ' ', kind, ' failed in 1 h (limit 3 and 20%)') AS detail
FROM (
    SELECT if(metric = 'flock_recordings_finished_last_hour', 'recordings', 'transcripts') AS kind,
           sumIf(value, labels['outcome'] = 'failed') AS failed, sum(value) AS finished
    FROM datum.samples_recent
    WHERE metric IN ('flock_recordings_finished_last_hour', 'flock_transcripts_finished_last_hour')
        AND resource_id = 'flock:control' AND ts = snapshot
    GROUP BY kind
)
WHERE failed >= 3 AND failed * 5 >= finished
