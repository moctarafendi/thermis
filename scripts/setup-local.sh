#!/usr/bin/env bash
# Generates local development configuration with fresh secrets (all files gitignored).
# Re-running keeps existing files; delete a file to regenerate it.
set -euo pipefail
cd "$(dirname "$0")/.."
PGPORT=${PGPORT:-5433}
PGUSER=${PGUSER:-$(whoami)}
rand() { openssl rand -base64 48 | tr -d '\n/+=' | cut -c1-48; }

if [[ ! -f .env.local-hydra ]]; then
  cat > .env.local-hydra <<EOT
DSN=postgres://${PGUSER}@localhost:${PGPORT}/thermis_hydra?sslmode=disable
SECRETS_SYSTEM=$(openssl rand -hex 32)
SECRETS_COOKIE=$(openssl rand -hex 32)
OAUTH2_TOKEN_HOOK_AUTH_CONFIG_VALUE=$(rand)
EOT
  echo "created .env.local-hydra"
fi
HOOK_KEY=$(grep '^OAUTH2_TOKEN_HOOK_AUTH_CONFIG_VALUE=' .env.local-hydra | cut -d= -f2-)
SERVICE_TOKEN=$(grep -s '^INTERNAL_SERVICE_TOKEN=' apps/api/.env | cut -d= -f2- || true)
SERVICE_TOKEN=${SERVICE_TOKEN:-$(rand)}

if [[ ! -f apps/api/.env ]] || ! grep -q THERMIS_ENCRYPTION_KEYS apps/api/.env; then
  cat > apps/api/.env <<EOT
NODE_ENV=development
LOG_LEVEL=info
DATABASE_URL=postgresql://${PGUSER}@localhost:${PGPORT}/thermis?schema=public
HYDRA_ADMIN_URL=http://127.0.0.1:4445
HYDRA_PUBLIC_URL=http://localhost:4444
THERMIS_ENCRYPTION_KEYS=k1:$(openssl rand -base64 32)
INTERNAL_SERVICE_TOKEN=${SERVICE_TOKEN}
TOKEN_HOOK_KEY=${HOOK_KEY}
PORTAL_ORIGIN=http://localhost:3000
AUTH_APP_PUBLIC_URL=http://localhost:3001
ADMIN_PORTAL_CLIENT_ID=thermis-admin-portal
ADMIN_PORTAL_CLIENT_SECRET=$(rand)
# Development only: lets you register a local mock OIDC provider on http://localhost.
ALLOW_INSECURE_DISCOVERY=true
BOOTSTRAP_ADMIN_EMAIL=admin@thermis.local
BOOTSTRAP_ADMIN_PASSWORD=$(rand | cut -c1-20)Aa1
EOT
  echo "created apps/api/.env"
fi

if [[ ! -f apps/auth/.env ]]; then
  cat > apps/auth/.env <<EOT
NODE_ENV=development
PORT=3001
PUBLIC_URL=http://localhost:3001
HYDRA_ADMIN_URL=http://127.0.0.1:4445
INTERNAL_API_URL=http://127.0.0.1:4001
INTERNAL_SERVICE_TOKEN=${SERVICE_TOKEN}
COOKIE_SECRET=$(openssl rand -base64 32)
EOT
  echo "created apps/auth/.env"
fi

if [[ ! -f apps/portal/.env.local ]]; then
  echo "THERMIS_API_URL=http://127.0.0.1:4000" > apps/portal/.env.local
  echo "created apps/portal/.env.local"
fi
echo "Bootstrap administrator: admin@thermis.local (password: BOOTSTRAP_ADMIN_PASSWORD in apps/api/.env)"
