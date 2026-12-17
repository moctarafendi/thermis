#!/usr/bin/env bash
# Token cache load test: one stress run of the k6 "resource" scenario (introspect + userinfo) per
# gateway configuration. k6 runs in a container on CPUs 2-3 with the WSL host network; the stack
# (setup.sh) is pinned to CPUs 0-1.
#
#   bash scripts/loadtest/wsl/run.sh "<name>:<off|memory|store>:<workers> ..."
#   bash scripts/loadtest/wsl/run.sh "memory-w1:memory:1 store-w1:store:1"
#
# Env: SCALE (3: 60 -> 1200 it/s), PROFILE (stress), TOKEN_POOL (200), STAMP (results folder suffix).
# Results: scripts/loadtest/results/cache-<STAMP>/ (k6 log + summary, monitor CSV, Redis stats);
# summarise with: python3 scripts/loadtest/wsl/analyze.py scripts/loadtest/results/cache-<STAMP>
set -u
CONFIGS=${1:-"off-w1:off:1 memory-w1:memory:1 store-w1:store:1 memory-w4:memory:4 store-w4:store:4"}
SCALE=${SCALE:-3}
PROFILE=${PROFILE:-stress}
TOKEN_POOL=${TOKEN_POOL:-200}
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
DIR=${THERMIS_LT_DIR:-$HOME/thermis-lt}
C="docker compose -f docker-compose.yml -f docker-compose.loadtest.yml --profile redis"
STAMP=${STAMP:-$(date +%Y%m%d-%H%M)}
OUT_REL="scripts/loadtest/results/cache-$STAMP"
OUT="$REPO/$OUT_REL"
mkdir -p "$OUT"
cd "$DIR/infra/docker" || { echo "run setup.sh first" >&2; exit 1; }
. "$REPO/scripts/loadtest/wsl/lib.sh" # absolute: the cd above breaks a relative $0

ensure_test_client || exit 1
{
  echo "stamp=$STAMP profile=$PROFILE scale=$SCALE token_pool=$TOKEN_POOL"
  echo "wsl: $(nproc) cpu, $(free -h | awk '/^Mem/ {print $2}') ram; docker $(docker version --format '{{.Server.Version}}')"
  echo "commit: $(git -C "$REPO" log --oneline -1) (+ working tree changes)"
} > "$OUT/env.txt"

for cfg in $CONFIGS; do
  IFS=: read -r name cache workers <<< "$cfg"
  echo "=== $(date +%T) $name (TOKEN_CACHE=$cache GATEWAY_WORKERS=$workers)"
  GATEWAY_TOKEN_CACHE=$cache GATEWAY_WORKERS=$workers $C up -d --force-recreate --no-deps gateway >/dev/null 2>&1
  wait_gateway
  got=$($C exec -T gateway sh -c 'echo "$TOKEN_CACHE/$GATEWAY_WORKERS"')
  echo "    gateway env: $got"
  [ "$got" = "$cache/$workers" ] || { echo "    gateway env mismatch, skipping"; continue; }
  rcli FLUSHALL >/dev/null 2>&1
  sleep 3

  OUT="$OUT/$name-monitor.csv" INTERVAL=2 taskset -c 2,3 bash "$REPO/scripts/loadtest/monitor.sh" >/dev/null 2>&1 &
  mpid=$!
  mkdir -p "$OUT/$name"
  run_k6 "$OUT_REL/$name" -e PROFILE="$PROFILE" -e SCALE="$SCALE" > "$OUT/$name-k6.log" 2>&1
  echo "    k6 exit $? (99 = a p95 threshold failed, expected past the knee)"
  kill "$mpid" 2>/dev/null; wait "$mpid" 2>/dev/null
  if [ "$cache" = "store" ]; then
    rcli INFO stats 2>/dev/null | grep -E '^(keyspace_hits|keyspace_misses|total_commands_processed)' > "$OUT/$name-redis.txt"
  fi
  $C logs --no-log-prefix --since 15m gateway 2>/dev/null | grep -cE '"level":"(warn|error)"' | sed 's/^/    gateway warn+error lines: /'
done
echo "=== done $(date +%T) -> $OUT_REL"
