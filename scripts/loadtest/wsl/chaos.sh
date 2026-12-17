#!/usr/bin/env bash
# Redis outage under load: gateway TOKEN_CACHE=store, k6 resource scenario at ~300 it/s (profile
# "load" = 60% of SCALE=2.5), Redis paused for 30 s at t=90 s (hung) and stopped for 30 s at t=180 s
# (gone). Per-request k6 output is kept (raw.csv.gz) for a 10-second timeline:
#
#   bash scripts/loadtest/wsl/chaos.sh
#   python3 scripts/loadtest/wsl/analyze-chaos.py scripts/loadtest/results/cache-<STAMP>
#
# Expected: no HTTP errors, p95 per 10 s well under 100 ms, the breaker opens within a second of the
# outage and closes after one PING once Redis is back (chaos-gateway-breaker.log).
set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
DIR=${THERMIS_LT_DIR:-$HOME/thermis-lt}
C="docker compose -f docker-compose.yml -f docker-compose.loadtest.yml --profile redis"
TOKEN_POOL=${TOKEN_POOL:-200}
STAMP=${STAMP:-$(date +%Y%m%d-%H%M)-chaos}
OUT_REL="scripts/loadtest/results/cache-$STAMP"
OUT="$REPO/$OUT_REL"
mkdir -p "$OUT/chaos"
cd "$DIR/infra/docker" || { echo "run setup.sh first" >&2; exit 1; }
. "$REPO/scripts/loadtest/wsl/lib.sh" # absolute: the cd above breaks a relative $0

ensure_test_client || exit 1
GATEWAY_TOKEN_CACHE=store GATEWAY_WORKERS=1 $C up -d --force-recreate --no-deps gateway >/dev/null 2>&1
wait_gateway
rcli FLUSHALL >/dev/null
OUT="$OUT/chaos-monitor.csv" INTERVAL=2 taskset -c 2,3 bash "$REPO/scripts/loadtest/monitor.sh" >/dev/null 2>&1 &
mpid=$!
run_k6 "$OUT_REL/chaos" --out "csv=$OUT_REL/chaos/raw.csv.gz" -e PROFILE=load -e SCALE=2.5 > "$OUT/chaos-k6.log" 2>&1 &
kpid=$!
until grep -q "puncak RPS" "$OUT/chaos-k6.log" 2>/dev/null; do sleep 0.5; done # end of the k6 setup
t0=$(date +%s)
echo "scenario start $(date -u +%T)Z" > "$OUT/chaos-timeline.txt"
at() {
  while [ $(($(date +%s) - t0)) -lt "$1" ]; do sleep 0.2; done
  echo "$(date -u +%T)Z t=$1s $2" >> "$OUT/chaos-timeline.txt"
}
at 90 "docker pause redis"; docker pause thermis-redis-1 >/dev/null
at 120 "docker unpause redis"; docker unpause thermis-redis-1 >/dev/null
at 180 "docker stop redis"; docker stop -t 1 thermis-redis-1 >/dev/null
at 210 "docker start redis"; docker start thermis-redis-1 >/dev/null
wait $kpid
echo "k6 exit $?" >> "$OUT/chaos-timeline.txt"
kill $mpid 2>/dev/null; wait $mpid 2>/dev/null
docker logs thermis-gateway-1 2>&1 | grep -E 'token cache store' | python3 -c '
import sys, json
for l in sys.stdin:
    try:
        d = json.loads(l)
    except Exception:
        continue
    print(d.get("time"), d.get("level"), d.get("msg"), d.get("error", ""), d.get("retryInSeconds", ""))
' > "$OUT/chaos-gateway-breaker.log"
GATEWAY_TOKEN_CACHE=memory $C up -d --force-recreate --no-deps gateway >/dev/null 2>&1
cat "$OUT/chaos-timeline.txt"
echo "-- breaker"
cat "$OUT/chaos-gateway-breaker.log"
echo "-> $OUT_REL"
