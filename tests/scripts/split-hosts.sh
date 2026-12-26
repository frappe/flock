#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
control_from=${1:-installer}
[[ "$control_from" == installer || "$control_from" == pilot ]] || { echo 'Usage: split-hosts.sh [installer|pilot]' >&2; exit 2; }
on() { lxc exec "$1" -- bash -euo pipefail -c "$2" _ "${@:3}"; }
address() { lxc query "/1.0/instances/$1/state" | jq -r --arg family "$2" '[.network.eth0.addresses[] | select(.family == $family and .scope == "global")][0].address // empty'; }
setting() { on "$1" 'sed -i "/^$1=/d" /etc/flock/flock.env; printf "%s=%s\n" "$1" "$2" >>/etc/flock/flock.env' "$2" "$3"; }
installer() { on "$1" "/root/flock/deploy/install.sh ${*:2}"; }
as_frappe() { lxc exec control -- runuser -u frappe -- bash -euo pipefail -c 'cd; export XDG_RUNTIME_DIR=/run/user/$(id -u) PATH="$HOME/pilot/bin:$HOME/.local/bin:$PATH"; eval "$1"' _ "$1"; }
flock_on_pilot() { as_frappe "pilot -b flock frappe flock $*"; }

git config --global --add safe.directory "$PWD"
archive=$(mktemp)
git archive --prefix=flock/ HEAD >"$archive"
serve_speech() {
  on "$1" 'systemd-run --quiet --unit=speech-stand-in --working-directory="$1" \
    "$2/node" node_modules/tsx/dist/cli.mjs tests/scripts/speech-stand-in.ts 9100' "$2" "$3"
}
serve_datum() {
  on "$1" 'systemd-run --quiet --unit=datum-stand-in python3 /root/flock/tests/scripts/datum-stand-in.py 9200 /root'
}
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
on media 'umount /proc/uptime
  python3 -c "import time; assert abs(float(open(\"/proc/uptime\").read().split()[0]) - time.clock_gettime(time.CLOCK_BOOTTIME)) < 1"'
control=$(address control inet6) tern=$(address tern inet6)
echo "Control $control, Tern $tern, Media Node $(address media inet)"

roles=(tern media)
[[ "$control_from" == pilot ]] || roles+=(control)
for role in "${roles[@]}"; do
  if installer "$role" --role "$role"; then echo "$role installed without settings" >&2; exit 1; fi
  on "$role" 'test "$(cat /etc/flock/role)" = "$1"' "$role"
done

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=media-1.example.com -addext subjectAltName=DNS:media-1.example.com \
  -keyout "$archive.key" -out "$archive.pem" 2>/dev/null
lxc file push --quiet --mode 0644 "$archive.pem" control/etc/ssl/media-1.pem
on control 'printf "%s media-1.example.com\n" "$1" >>/etc/hosts' "$(address media inet)"
install_control_with_pilot() {
  local repository
  repository=$(mktemp -d)
  git clone --quiet --bare --no-local . "$repository/flock.git"
  git -C "$repository/flock.git" update-ref refs/heads/under-test "$(git rev-parse HEAD)"
  tar -C "$repository" -cf - flock.git | on control 'tar -xf - -C /srv; chown -R root:root /srv/flock.git; chmod -R a+rX /srv/flock.git
    git config --system --add safe.directory /srv/flock.git'
  on control 'apt-get update -qq; apt-get install -y -qq curl ffmpeg >/dev/null; curl -fsSL https://raw.githubusercontent.com/frappe/pilot/develop/install.sh | sh'
  as_frappe 'command -v pilot >/dev/null || curl -fsSL https://raw.githubusercontent.com/frappe/pilot/develop/install.sh | sh
    pilot new flock --frappe-branch develop --admin-password "Aa1!$(openssl rand -hex 16)"
    pilot -b flock init --no-dev
    pilot -b flock get-app file:///srv/flock.git --branch under-test
    pilot -b flock setup production --admin-domain admin.flock.test
    pilot -b flock new-site control.flock.test --admin-password "Aa1!$(openssl rand -hex 16)"'
  as_frappe "pilot -b flock frappe --site control.flock.test set-config -p flock '{\"PRIVATE_IP\":\"$control\",\"FLOCK_RECORDING\":1,\"FLOCK_RECORDING_ALLOW_PRIVATE\":1,\"STT_URL\":\"http://127.0.0.1:9100\",\"STT_API_KEY\":\"local-caption-fixture\",\"FLOCK_DATUM_URL\":\"http://127.0.0.1:9200\",\"FLOCK_DATUM_REGION\":\"test\",\"FLOCK_CENTRAL_URL\":\"http://127.0.0.1:9200\",\"FLOCK_CENTRAL_TOKEN\":\"stand-in\",\"FLOCK_RECORDING_MIN_FREE_BYTES\":1,\"FLOCK_TRANSCRIPTION_MIN_FREE_BYTES\":1}'"
  as_frappe 'pilot -b flock install-app control.flock.test flock_control
    unit=$(systemctl --user list-unit-files --no-legend "*flock_control-recorder*" | awk "{print \$1; exit}")
    mkdir -p ~/.config/systemd/user/"$unit".d
    printf "[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=/etc/ssl/media-1.pem\nEnvironment=FLOCK_RECORDING_ALLOW_PRIVATE=1\n" >~/.config/systemd/user/"$unit".d/test-ca.conf
    systemctl --user daemon-reload
    pilot -b flock processes restart flock_control
    pilot -b flock processes ls'
}
if [[ "$control_from" == installer ]]; then
  for address in 203.0.113.10 127.0.0.1; do
    setting control PRIVATE_IP "$address"
    if installer control; then echo "Control accepted $address for its internal API" >&2; exit 1; fi
  done
  setting control PRIVATE_IP "$control"
  setting control FLOCK_RECORDING 1
  setting control FLOCK_RECORDING_ALLOW_PRIVATE 1
  setting control CONTROL_DB_BUFFER_POOL_SIZE 256M
  setting control STT_URL http://127.0.0.1:9100
  setting control NODE_EXTRA_CA_CERTS /etc/ssl/media-1.pem
  setting control FLOCK_RECORDING_MIN_FREE_BYTES 1
  setting control FLOCK_TRANSCRIPTION_MIN_FREE_BYTES 1
  setting control FLOCK_DATUM_URL http://127.0.0.1:9200
  setting control FLOCK_DATUM_REGION test
  setting control FLOCK_CENTRAL_URL http://127.0.0.1:9200
  on control 'umask 077; printf local-caption-fixture >/etc/flock/stt-key; echo stand-in >/etc/flock/central-token'
fi
serve_datum control
setting media FLOCK_DATUM_AGENT 1
serve_datum media
setting tern PUBLIC_IP "$(address tern inet)"
setting tern PRIVATE_IP "$tern"
setting tern TURN_ALLOWED_PEER_IPS "$(address media inet)"

declare -A pids
for role in control tern; do
  if [[ "$role$control_from" == controlpilot ]]; then install_control_with_pilot; else installer "$role"; fi >"$archive.$role" 2>&1 &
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
setting media STT_URL http://127.0.0.1:9100
on media 'umask 077; printf local-caption-fixture >/etc/flock/stt-key'
setting media CONTROL_URL "http://[$control]"
if installer media 2>"$archive.port"; then echo 'The Media Node accepted a Control URL without a port' >&2; exit 1; fi
grep 'CONTROL_URL must be https' "$archive.port"
setting media CONTROL_URL "http://[$control]:8020"
if installer media; then echo 'The Media Node installed without its secrets' >&2; exit 1; fi
if [[ "$control_from" == pilot ]]; then flock_on_pilot node secret media-1; else on control 'flockctl node secret media-1'; fi | jq -r .secret | on media 'umask 077; cat >/etc/flock/node-secret'
on tern 'cat /etc/flock/turn-secret' | on media 'umask 077; cat >/etc/flock/turn-secret'
installer media

setting tern FLOCK_DATUM_AGENT 1
setting tern CONTROL_URL "http://[$control]:8020"
if installer tern; then echo 'The Tern Node turned on its agent without a secret' >&2; exit 1; fi
if [[ "$control_from" == pilot ]]; then flock_on_pilot tern secret tern-1; else on control 'flockctl tern secret tern-1'; fi | jq -r .secret | on tern 'umask 022; cat >/etc/flock/tern-secret'
serve_datum tern
installer tern
test "$(on tern 'stat -c "%a %U" /etc/flock/tern-secret')" = '600 root'
on tern 'old=/opt/flock/releases/before-datum
  mkdir -p "$old/deploy/systemd"; touch "$old/.complete" "$old/deploy/tern.env.example" "$old/deploy/systemd/flock-datum-agent.timer"
  before=$(readlink /opt/flock/previous || true); ln -sfn "$old" /opt/flock/previous
  if flockctl rollback 2>/tmp/rollback; then exit 1; fi
  grep "Remove FLOCK_DATUM_AGENT" /tmp/rollback
  systemctl is-active flock-datum-agent.timer
  rm -r "$old" /opt/flock/previous; [[ -z "$before" ]] || ln -s "$before" /opt/flock/previous'

for role in "${roles[@]}"; do
  on "$role" 'flockctl status; flockctl wait; test -z "$(systemctl list-units --plain --no-legend --state=failed "flock*")"'
done
if [[ "$control_from" == installer ]]; then
  on control 'systemctl is-active flock-{control,mariadb,redis,gateway,recording} flock-transcription@{1,2}
    test ! -e /etc/systemd/system/flock-turn.service'
fi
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

lxc file push --quiet "$archive.pem" media/etc/ssl/media-1.pem
lxc file push --quiet "$archive.key" media/etc/ssl/media-1.key
on media 'apt-get install -y -qq nginx >/dev/null
  cat >/etc/nginx/conf.d/signal.conf <<EOF
server {
  listen 443 ssl;
  ssl_certificate /etc/ssl/media-1.pem;
  ssl_certificate_key /etc/ssl/media-1.key;
  location / {
    proxy_pass http://127.0.0.1:7880;
    proxy_http_version 1.1;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection upgrade;
    proxy_read_timeout 1h;
  }
}
EOF
  nginx -t; systemctl restart nginx'
serve_speech media /opt/flock/current /opt/flock/vendor/node/bin
if [[ "$control_from" == pilot ]]; then
  serve_speech control /home/frappe/pilot/benches/flock/apps/flock_control /usr/bin
  flock_on_pilot node list | jq -e '.[] | select(.name == "media-1") | .status == "Active" and .own_secret' >/dev/null
  as_frappe 'umask 077; mkdir -p ~/credentials'
  flock_on_pilot provision bootstrap --site-uuid 11111111-1111-4111-8111-111111111111 --environment test --operation-id one \
    --identity-confirmed --label split --output-dir /home/frappe/credentials --output-name split.json
  on control 'cat /home/frappe/credentials/split.json' >"$archive.credential"
  echo "$(address control inet) control.flock.test" >>/etc/hosts
  api=http://control.flock.test
else
  serve_speech control /opt/flock/current /opt/flock/vendor/node/bin
  on control 'flockctl node list' | jq -e '.[] | select(.name == "media-1") | .status == "Active" and .own_secret' >/dev/null
  on control 'flockctl project create split >/dev/null; cat /var/lib/flock/credentials/split.json' >"$archive.credential"
  lxc config device add control api proxy listen=tcp:127.0.0.1:18880 connect=tcp:127.0.0.1:7880
  api=http://127.0.0.1:18880
fi
on media 'timeout 120 bash -c "until grep -q flock_workers_available /root/seen.jsonl; do sleep 2; done"'
test "$(on media 'cat /root/seen.jsonl' | jq -r .machine | sort -u)" = flock:media-1
on tern 'timeout 120 bash -c "until grep -q flock_tern_sessions /root/seen.jsonl && grep -q system_boot_time_seconds /root/seen.jsonl; do sleep 2; done"'
test "$(on tern 'cat /root/seen.jsonl' | jq -r .machine | sort -u)" = flock:tern:tern-1
on tern 'jq -se "[.[].samples[]? | select(.metric == \"flock_tern_ready\") | .value] | last == 1" /root/seen.jsonl'
if on media 'curl -fsS --globoff "http://[$1]:3480/metrics"' "$tern"; then echo 'Tern showed its metrics to another host' >&2; exit 1; fi
if [[ "$control_from" == pilot ]]; then beacon=$(flock_on_pilot beacon-token | jq -r .token); else beacon=$(on control 'flockctl beacon-token' | jq -r .token); fi
beacon=(curl -fsS -H "Authorization: token $beacon" "$api/v1/beacon/resources")
"${beacon[@]}" -D "$archive.headers" | jq -e '[.resources[] | [.resource_id, .status]] == [["flock:control", "Active"], ["flock:media-1", "Active"], ["flock:tern:tern-1", "Active"]]'
etag=$(sed -n 's/^etag: *//Ip' "$archive.headers" | tr -d '\r')
test "$("${beacon[@]}" -H "If-None-Match: $etag" -o /dev/null -w '%{http_code}')" = 304
if [[ "$control_from" == installer ]] && on control 'flockctl beacon-token show'; then echo 'flockctl replaced a token it was asked to show' >&2; exit 1; fi
"${beacon[@]}" -o /dev/null
test "$(curl -fsS "$api/v1/health")" = '{"status":"ok"}'
node node_modules/tsx/dist/cli.mjs tests/scripts/split-call.ts "$api" "$archive.credential" "MAP media-1.example.com $(address media inet)"

for role in "${roles[@]}"; do
  installer "$role"
  on "$role" 'systemctl restart flock.target; flockctl wait'
done
if [[ "$control_from" == installer ]]; then
  health() { timeout 60 bash -c 'until test "$(curl -s -o /dev/null -w "%{http_code}" "$1")" = "$2"; do sleep 1; done' _ "$api/v1/health" "$1"; }
  on control 'systemctl stop flock-control'
  health 503
  curl -fsS "$api/health" >/dev/null
  on control 'systemctl start flock-control; flockctl wait'
  health 200
fi
echo 'Separate hosts test passed'
