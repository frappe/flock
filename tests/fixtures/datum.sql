CREATE DATABASE datum;
CREATE TABLE datum.samples
(
    ts          DateTime64(3, 'UTC'),
    metric      LowCardinality(String),
    resource_id String,
    labels      Map(LowCardinality(String), String),
    value       Float64
)
ENGINE = MergeTree
ORDER BY (resource_id, metric, ts);
CREATE TABLE datum.samples_recent AS datum.samples ENGINE = MergeTree ORDER BY (metric, ts, resource_id);
CREATE MATERIALIZED VIEW datum.samples_recent_mv TO datum.samples_recent AS
SELECT ts, metric, resource_id, labels, value FROM datum.samples;
CREATE VIEW datum.latest_value AS
SELECT resource_id, labels, argMax(value, ts) AS value, max(ts) AS last_ts
FROM datum.samples_recent
WHERE metric = {metric:String} AND ts > now() - toIntervalSecond({window:UInt32}) AND ts <= now() + INTERVAL 1 MINUTE
GROUP BY resource_id, labels;
CREATE VIEW datum.counter_increase AS
SELECT resource_id, labels, length(vals) AS samples,
       arraySum(arrayMap((d, v) -> if(d >= 0, d, v), arrayDifference(vals), vals)) AS increase
FROM (
    SELECT resource_id, labels, arrayMap(x -> x.2, arraySort(groupArray((ts, value)))) AS vals
    FROM datum.samples_recent
    WHERE metric = {metric:String} AND ts > now() - toIntervalSecond({window:UInt32}) AND ts <= now() + INTERVAL 1 MINUTE
    GROUP BY resource_id, labels
);
