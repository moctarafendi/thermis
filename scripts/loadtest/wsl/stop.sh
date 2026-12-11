#!/usr/bin/env bash
# Stops a test in progress (k6 container, monitor) and the test stack. `down -v` instead of `stop`
# also deletes its Postgres volume.
set -u
DIR=${THERMIS_LT_DIR:-$HOME/thermis-lt}
for p in $(pgrep -f "loadtest/monitor[.]sh"); do kill "$p" 2>/dev/null; done
ids=$(docker ps -q --filter ancestor=grafana/k6:latest)
[ -n "$ids" ] && docker stop $ids >/dev/null
cd "$DIR/infra/docker" && docker compose -f docker-compose.yml -f docker-compose.loadtest.yml --profile valkey stop
echo "running containers: $(docker ps -q | wc -l)"
