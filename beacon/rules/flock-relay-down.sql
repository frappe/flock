-- title: Relay down
-- description: A gateway cannot reach its Tern Node. People behind strict firewalls cannot connect.
-- severity: High
-- resource_type: Flock Control, Flock Media Node
-- runbook_url: https://github.com/frappe/flock/blob/main/beacon/runbooks/flock-relay-down.md
-- charts: flock-people
-- interval: 60
-- pending_for: 180
-- resolve_after: 180
SELECT resource_id, '' AS alert_key, value, 'the Tern Node does not answer this gateway' AS detail
FROM datum.latest_value(metric = 'flock_turn_available', window = 300)
WHERE startsWith(resource_id, 'flock:') AND value = 0
