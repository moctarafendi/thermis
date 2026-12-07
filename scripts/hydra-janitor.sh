#!/usr/bin/env bash
# Cleans up Hydra's database for the local (non-Docker) setup: expired/inactive tokens, finished
# login/consent/logout requests and expired grants. Hydra never deletes these itself.
# Same settings as the docker-compose service and the Kubernetes CronJob. Safe to run any time;
# only rows that can no longer be used and are older than 24 hours are deleted.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; source .env.local-hydra; set +a
exec ./.tools/hydra/hydra.exe janitor -e -c infra/hydra/hydra.yml --tokens --requests --grants --keep-if-younger 24h --batch-size 500 --limit 200000 "$@"
