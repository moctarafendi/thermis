#!/usr/bin/env bash
# Runs the downloaded Hydra binary (./.tools/hydra) against the local Postgres.
# Used when Docker is not available. Reads secrets from ./.env.local-hydra (gitignored).
set -euo pipefail
cd "$(dirname "$0")/.."
ENV_FILE=.env.local-hydra
if [[ ! -f $ENV_FILE ]]; then
  cat > $ENV_FILE <<EOT
DSN="postgres://$(whoami)@localhost:5432/thermis_hydra?sslmode=disable&max_conns=40&max_idle_conns=20"
SECRETS_SYSTEM=$(openssl rand -hex 32)
SECRETS_COOKIE=$(openssl rand -hex 32)
OAUTH2_TOKEN_HOOK_AUTH_CONFIG_VALUE=$(openssl rand -hex 32)
EOT
  echo "Created $ENV_FILE with fresh secrets"
fi
set -a; source $ENV_FILE; set +a
./.tools/hydra/hydra.exe migrate sql up -e --yes
# --dev permits the http:// issuer on localhost. Never use --dev outside local development.
exec ./.tools/hydra/hydra.exe serve all --config infra/hydra/hydra.yml --dev
