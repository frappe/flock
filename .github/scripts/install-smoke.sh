#!/usr/bin/env bash
set -euo pipefail
flockctl status
flockctl wait
flockctl project create smoke
credential=/var/lib/flock/credentials/smoke.json
secret=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["secret"])' "$credential")
gateway=http://127.0.0.1:7880
session=$(curl -fsS -H "Authorization: Bearer $secret" -H 'Content-Type: application/json' \
  --data "{\"room\":\"smoke\",\"operation_id\":\"$(cat /proc/sys/kernel/random/uuid)\"}" "$gateway/v1/sessions/ensure")
grant=$(python3 - "$session" <<'PY'
import json, sys
s = json.loads(sys.argv[1])
print(json.dumps(dict(room='smoke', subject='alice', session=s['session'], incarnation=s['incarnation'])))
PY
)
curl -fsS -H "Authorization: Bearer $secret" -H 'Content-Type: application/json' --data "$grant" "$gateway/v1/grants" |
  python3 -c 'import json,sys; g=json.load(sys.stdin); assert g, g; print("grant issued:", sorted(g))'
flockctl project describe /var/lib/flock/credentials/smoke.json
flockctl project rotate /var/lib/flock/credentials/smoke.json
python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["secret"] != sys.argv[2]' "$credential" "$secret"
test "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $secret" -H 'Content-Type: application/json' \
  --data '{"room":"smoke","operation_id":"x"}' "$gateway/v1/sessions/ensure")" != 200
for _ in {1..30}; do grep -q '"ready"' /var/lib/flock/turn/health.json 2>/dev/null && break; sleep 1; done
cat /var/lib/flock/turn/health.json; echo
ss -lunp | grep -E ':(3478|50000)\b'
systemctl restart flock.target
flockctl wait
echo 'Install smoke test passed'
