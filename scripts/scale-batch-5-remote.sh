#!/usr/bin/env bash
# Binary built locally using the pinned Go toolchain. No remote toolchain/host installs.
set -euo pipefail
hostname
printf 'SOURCE_SHA=%s N=%s BURST=%s ROOM=%s\n' "$SOURCE_SHA" "$N" "$BURST" "$ROOM"
container=
owned_image=0
image=mcr.microsoft.com/playwright@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d
original_nofile=$(ulimit -Sn)
printf 'NOFILE_BEFORE=%s HARD=%s\n' "$original_nofile" "$(ulimit -Hn)"
work=$(mktemp -d /tmp/flock-batch5.XXXXXX)
printf '%s\n' "$SOURCE_SHA" > "$work/.flock-batch5-source"
cleanup(){ status=$?;trap - EXIT;[[ -z ${client:-} ]] || kill "$client" 2>/dev/null || true;[[ -z ${monitor:-} ]] || wait "$monitor" || true;wait || true;if [[ -f "$work/receivers.jsonl" ]];then cat "$work/receivers.jsonl";fi;if [[ -f "$work/receivers.stderr" ]];then cat "$work/receivers.stderr";fi;if [[ -n "$container" ]];then docker logs "$container" || true;docker rm -f "$container" || true;fi;if [[ $owned_image == 1 ]];then docker image rm "$image" || true;fi;[[ "$work" == /tmp/flock-batch5.* && "$(cat "$work/.flock-batch5-source")" == "$SOURCE_SHA" ]] || { echo OWNERSHIP_CHECK_FAILED;exit 1; };rm -rf "$work";echo OWNED_WORK_REMOVED;ulimit -Sn "$original_nofile";printf 'NOFILE_AFTER=%s\n' "$(ulimit -Sn)";sysctl net.core.rmem_max net.core.wmem_max;docker ps -a --no-trunc;docker images -q | wc -l;ls /tmp;printf 'REMOTE_EXIT=%s\n' "$status";exit "$status"; }
trap cleanup EXIT
printf 'OWNED_WORK=%s\n' "$work"
ulimit -Sn 8192
printf 'NOFILE_RUN=%s\n' "$(ulimit -Sn)"
sysctl net.core.rmem_max net.core.wmem_max
docker ps -a --no-trunc
docker images -q | wc -l
ls /tmp
cat /proc/net/{dev,snmp}
python3 -c 'import urllib.request; print("DIRECT_HTTP_ROOM", urllib.request.urlopen("http://103.48.90.246:7898/room", timeout=5).read().decode())'
tar -xzf - -C "$work"
cp "$work/.dev/scale-batch-2/receivers" "$work/receivers"
chmod 700 "$work/receivers"
if [[ ${REMOTE_PUBLISHERS:-0} -gt 0 ]];then
 python3 -c 'import socket; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind(("127.0.0.1",17898)); s.close(); print("PUBLISHER_LOOPBACK_PORT_FREE")' 
 if ! docker image inspect "$image" >/dev/null 2>&1;then owned_image=1;docker pull "$image";printf '%s\n' "$SOURCE_SHA" > "$work/.flock-batch5-owned-image";fi
 docker image inspect --format '{{json .RepoDigests}}' "$image"
 container=$(basename "$work")
 docker run -d --name "$container" --label flock.batch5.source="$SOURCE_SHA" --label flock.batch5.work="$work" --label flock.batch5.image-owned="$owned_image" --network host --memory=2g --shm-size=256m -v "$work:/work:ro" -w /work -e PUBLISHERS="$REMOTE_PUBLISHERS" -e PUBLISHER_OFFSET="${PUBLISHER_OFFSET:-2}" -e WORKLOAD_PROFILE="${WORKLOAD_PROFILE:-baseline}" -e PUBLISHER_URL=http://127.0.0.1:17898 "$image" bash -c 'node tests/load/native-publisher-proxy.mjs & proxy=$!; trap "kill $proxy 2>/dev/null || true" EXIT; node tests/load/native-publisher.mjs'
 for _ in {1..600};do
  python3 -c 'from pathlib import Path;import sys,json;p={k:float(Path("/proc/pressure/"+k).read_text().split("avg10=")[1].split()[0]) for k in ("cpu","memory")};stop=p["cpu"]>50 or p["memory"]>0.1;print(json.dumps({"remotePublisherStartupStop":p})) if stop else None;sys.exit(stop)' || { echo PUBLISHER_STARTUP_PRESSURE_STOP;exit 3; }
  if [[ $(docker inspect --format '{{.State.Running}}' "$container") != true ]];then echo PUBLISHER_CONTAINER_STOP;docker inspect --format '{{json .State}}' "$container";exit 3;fi
  if docker logs "$container" 2>&1 | grep -q PUBLISHER_READY;then break;fi;sleep .2;done
 docker logs "$container" 2>&1 | grep PUBLISHER_READY
fi
"$work/receivers" -url http://103.48.90.246:7898 -room "$ROOM" -n "$N" -burst "$BURST" -hold 10s > "$work/receivers.jsonl" 2> "$work/receivers.stderr" &
client=$!
publisher_root=0
if [[ -n "$container" ]];then publisher_root=$(docker inspect --format '{{.State.Pid}}' "$container");fi
(
 while kill -0 "$client" 2>/dev/null;do
  python3 - "$client" "$publisher_root" <<'SAMPLE'
import json,time,sys,os
from pathlib import Path
p=Path('/proc')/sys.argv[1]
publisher=[]
if int(sys.argv[2]):
 rows={}
 for proc in Path('/proc').iterdir():
  if not proc.name.isdigit():continue
  try:
   st=(proc/'stat').read_text().split(') ',1)[1].split();status=(proc/'status').read_text()
   rows[int(proc.name)]=dict(pid=int(proc.name),parent=int(st[1]),ticks=int(st[11])+int(st[12]),rssKiB=int(status.split('VmRSS:')[1].split()[0]))
  except (FileNotFoundError,ProcessLookupError,PermissionError,IndexError):pass
 owned={int(sys.argv[2])}
 while True:
  children={pid for pid,row in rows.items() if row['parent'] in owned}
  if children<=owned:break
  owned|=children
 publisher=[row for pid,row in rows.items() if pid in owned]
try:
 print(json.dumps(dict(remoteSample=True,publisherProcesses=publisher,monotonic=time.monotonic(),clockTicks=os.sysconf('SC_CLK_TCK'),stat=(p/'stat').read_text(),status=(p/'status').read_text(),pressure={k:Path('/proc/pressure/'+k).read_text() for k in ('cpu','memory')},network={k:Path('/proc/net/'+k).read_text() for k in ('dev','snmp','udp')})),flush=True)
except FileNotFoundError:pass
SAMPLE
  if ! python3 -c 'from pathlib import Path; import sys; p=lambda k:float(Path("/proc/pressure/"+k).read_text().split("avg10=")[1].split()[0]);sys.exit(p("cpu")>50 or p("memory")>0.1)';then echo PRESSURE_STOP;kill "$client";exit 3;fi
  sleep 1
 done
) & monitor=$!
set +e
wait "$client";status=$?
set -e
cat /proc/net/{dev,snmp}
exit "$status"
