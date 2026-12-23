#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
on() { lxc exec "$1" -- bash -euo pipefail -c "$2" _ "${@:3}"; }
address() { lxc query "/1.0/instances/$1/state" | jq -r --arg family "$2" '[.network.eth0.addresses[] | select(.family == $family and .scope == "global")][0].address // empty'; }
setting() { on "$1" 'sed -i "/^$1=/d" /etc/flock/flock.env; printf "%s=%s\n" "$1" "$2" >>/etc/flock/flock.env' "$2" "$3"; }
installer() { on "$1" "/root/flock/deploy/install.sh ${*:2}"; }

git config --global --add safe.directory "$PWD"
archive=$(mktemp)
git archive --prefix=flock/ HEAD >"$archive"
create() {
  lxc launch "ubuntu:$2" "$1" -c limits.kernel.nofile=1048576
  for _ in {1..60}; do
    [[ -z "$(address "$1" inet)" || -z "$(address "$1" inet6)" ]] || break
    sleep 1
  done
  lxc exec "$1" -- cloud-init status --wait || true
  lxc file push --quiet "$archive" "$1/root/flock.tar"
  on "$1" 'tar -xf /root/flock.tar -C /root'
}
create control 26.04
create tern 24.04
create media 24.04
control=$(address control inet6) tern=$(address tern inet6)
echo "Control $control, Tern $tern, Media Node $(address media inet)"

for role in control tern media; do
  if installer "$role" --role "$role"; then echo "$role installed without settings" >&2; exit 1; fi
  on "$role" 'test "$(cat /etc/flock/role)" = "$1"' "$role"
done

for address in 203.0.113.10 127.0.0.1; do
  setting control PRIVATE_IP "$address"
  if installer control; then echo "Control accepted $address for its internal API" >&2; exit 1; fi
done
setting control PRIVATE_IP "$control"
setting control FLOCK_RECORDING 1
setting control CONTROL_DB_BUFFER_POOL_SIZE 256M
setting control STT_URL http://127.0.0.1:9/v1
on control 'umask 077; echo stand-in >/etc/flock/stt-key'
setting tern PUBLIC_IP "$(address tern inet)"
setting tern PRIVATE_IP "$tern"
setting tern TURN_ALLOWED_PEER_IPS "$(address media inet)"

declare -A pids
for role in control tern; do
  installer "$role" >"$archive.$role" 2>&1 &
  pids[$role]=$!
done
for role in "${!pids[@]}"; do
  wait "${pids[$role]}" || { cat "$archive.$role"; echo "Installing $role failed" >&2; exit 1; }
done

setting media PUBLIC_IP "$(address media inet)"
setting media FLOCK_NODE_ID media-1
setting media CONTROL_URL "http://[$control]:8020"
setting media FLOCK_SIGNALING_URL wss://media-1.example.com/signal
setting media TURN_URLS "turn:$(address tern inet):3478?transport=udp"
setting media TURN_HEALTH_URL "http://[$tern]:3480/turn-health"
setting media STT_URL http://127.0.0.1:9/v1
on media 'umask 077; echo stand-in >/etc/flock/stt-key'
setting media CONTROL_URL "http://[$control]"
if installer media 2>"$archive.port"; then echo 'The Media Node accepted a Control URL without a port' >&2; exit 1; fi
grep 'CONTROL_URL must be https' "$archive.port"
setting media CONTROL_URL "http://[$control]:8020"
if installer media; then echo 'The Media Node installed without its secrets' >&2; exit 1; fi
on control 'flockctl node secret media-1' | jq -r .secret | on media 'umask 077; cat >/etc/flock/node-secret'
on tern 'cat /var/lib/flock/data/turn-secret' | on media 'umask 077; cat >/etc/flock/turn-secret'
installer media

for role in control tern media; do
  on "$role" 'flockctl status; flockctl wait; test -z "$(systemctl list-units --plain --no-legend --state=failed "flock*")"'
done
on control 'systemctl is-active flock-{control,mariadb,redis,gateway,recording} flock-transcription@{1,2}
  test ! -e /etc/systemd/system/flock-turn.service'
on media 'systemctl is-active flock-gateway flock-captions@{1,2}
  test ! -e /var/lib/flock/mariadb && test ! -e /opt/flock/vendor/mariadb && test ! -e /etc/systemd/system/flock-control.service'
on tern 'systemctl is-active flock-turn flock-turn-health
  test ! -e /etc/systemd/system/flock-gateway.service'
on media 'timeout 10 openssl s_client -connect "$1:443" </dev/null 2>/dev/null | grep -q "BEGIN CERTIFICATE"' "$(address tern inet)"
if on media 'flockctl node list'; then echo 'A Media Node ran a Control command' >&2; exit 1; fi
if installer media --role tern; then echo 'A Media Node changed its role' >&2; exit 1; fi

on media 'sed "s/^FLOCK_NODE_ID=.*/FLOCK_NODE_ID=media-2/" -i /etc/flock/flock.env
  flockctl status | grep -E "^control +not answering"
  sed "s/^FLOCK_NODE_ID=.*/FLOCK_NODE_ID=media-1/" -i /etc/flock/flock.env
  flockctl status | grep -E "^control +healthy"'
long=$(printf 'a%.0s' {1..60})
setting media FLOCK_SIGNALING_URL "wss://$long.$long.$long.example.com/signal"
if installer media 2>"$archive.refused"; then echo 'Installed a Media Node that Control refuses' >&2; exit 1; fi
grep 'Control did not accept this Media Node' "$archive.refused"
setting media FLOCK_SIGNALING_URL wss://media-1.example.com/signal
installer media
on media 'flockctl status | grep -E "^relay +healthy"'
on media 'mkdir -p /root/old/deploy; printf "#!/bin/sh\ntouch /root/old/ran\n" >/root/old/deploy/install.sh; chmod +x /root/old/deploy/install.sh
  if flockctl upgrade --source /root/old; then echo "Upgraded to a release without roles" >&2; exit 1; fi
  test ! -e /root/old/ran'

on control 'flockctl node list' | jq -e '.[] | select(.name == "media-1") | .status == "Active" and .own_secret' >/dev/null
grant=$(on control 'flockctl project create split >/dev/null
  secret=$(python3 -c "import json; print(json.load(open(\"/var/lib/flock/credentials/split.json\"))[\"secret\"])")
  curl -fsS -H "Authorization: Bearer $secret" --data "{\"room\":\"split\",\"subject\":\"alice\"}" http://127.0.0.1:7880/v1/grants')
jq -e '.signaling_url == "wss://media-1.example.com/signal"' <<<"$grant" >/dev/null
on media 'cat >/root/join.cjs; /opt/flock/vendor/node/bin/node /root/join.cjs "$1"' "$grant" <<'JS'
const {WebSocket} = require('/opt/flock/current/node_modules/ws');
const ws = new WebSocket('ws://127.0.0.1:7880/signal');
const fail = reason => { console.error(reason); process.exit(1); };
setTimeout(() => fail('The Media Node did not answer the join'), 15000);
ws.on('error', fail);
ws.on('close', (code, reason) => fail(`Closed: ${code} ${reason}`));
ws.on('open', () => ws.send(JSON.stringify({id: 1, method: 'join', data: {...JSON.parse(process.argv[2]), protocol: 1}})));
ws.on('message', raw => {
  const message = JSON.parse(String(raw));
  if (message.id !== 1) return;
  const relay = message.result?.iceServers?.[0];
  if (!relay?.credential || message.result.relayUnavailable) fail(`No relay in the join reply: ${JSON.stringify(message.error ?? message.result?.iceServers)}`);
  console.log('Joined on the Media Node with a relay on the Tern Node');
  process.exit(0);
});
JS

for role in control tern media; do
  installer "$role"
  on "$role" 'systemctl restart flock.target; flockctl wait'
done
echo 'Separate hosts test passed'
