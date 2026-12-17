#!/usr/bin/env bash
# docker compose for the development stack of scripts/dev/wsl/setup.sh (run inside WSL), e.g.
#
#   bash scripts/dev/wsl/compose.sh ps
#   bash scripts/dev/wsl/compose.sh logs -f api auth
#   bash scripts/dev/wsl/compose.sh restart gateway
#   bash scripts/dev/wsl/compose.sh stop             # down -v also deletes the Postgres volume
set -euo pipefail
DIR=${THERMIS_DEV_DIR:-$HOME/thermis-dev}
[ -f "$DIR/infra/docker/docker-compose.dev.yml" ] || { echo "no development stack in $DIR: run scripts/dev/wsl/setup.sh first" >&2; exit 1; }
cd "$DIR/infra/docker"
exec docker compose -p thermis-dev -f docker-compose.yml -f docker-compose.dev.yml "$@"
