#!/usr/bin/env bash
set -euo pipefail
work=${1:?}
[[ "$work" == /tmp/flock-batch9.* ]]
mkdir -p "$work/repo/.dev/control-bench/logs" "$work/repo/.dev/scale-batch-1"
docker exec -d -w /home/t3code/projects/flock -e PATH=/work/bin:/usr/bin:/bin -e FLOCK_DATA_DIR=/home/t3code/projects/flock/.dev/data -e RTC_LISTEN_IP=0.0.0.0 -e RTC_ANNOUNCED_IP=103.48.90.155 -e SCALE_TRACE=1 -e FLOCK_ADMISSION_CONCURRENCY=32 flock-batch9-stack bash -c 'node --import tsx tests/load/batch-9-host.ts > /work/logs/host.log 2>&1'
for _ in {1..100};do
 if docker exec flock-batch9-stack curl -fsS http://127.0.0.1:7898/room;then echo;exit 0;fi
 sleep .1
done
tail -40 "$work/logs/host.log"
tail -40 "$work/logs/control.log"
exit 1
