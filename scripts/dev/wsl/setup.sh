#!/usr/bin/env bash
# The whole Thermis stack of infra/docker (production images, Redis included) for development in WSL2
# with Docker Engine, built from the current working tree (uncommitted changes included). Run inside
# WSL; run it again after changing code (only changed images are rebuilt and recreated):
#
#   bash /mnt/c/<path>/thermis/scripts/dev/wsl/setup.sh
#
# THERMIS_DEV_DIR (default ~/thermis-dev) holds a copy of the repository on the WSL filesystem, its
# infra/docker/.env (generated once with random development secrets, never production values; delete
# it to start over) and docker-compose.dev.yml: Postgres 16 in a container (docker-compose.yml expects
# an external one), Hydra admin on 127.0.0.1:4445, image builds on the WSL host network (over a VPN
# the Docker bridge can stall large downloads without any error). Compose project: thermis-dev.
#
# THERMIS_DEV_ADMIN_PASSWORD sets the portal administrator's password on the first run (default:
# random, printed at the end). Day-to-day commands: scripts/dev/wsl/compose.sh.
# Needs: Docker Engine, rsync, openssl, git.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
DIR=${THERMIS_DEV_DIR:-$HOME/thermis-dev}
for c in docker rsync openssl git; do command -v "$c" >/dev/null || { echo "missing: $c" >&2; exit 1; }; done
# Same ports as the load-test stack (project "thermis"): only one of them can run.
if [ -n "$(docker ps -q --filter label=com.docker.compose.project=thermis)" ]; then
  echo "the load-test stack is running (ports 3000, 3001, 4444): stop it first with scripts/loadtest/wsl/stop.sh" >&2
  exit 1
fi

# 1. Copy of the working tree (scripts/wsl/sync-tree.sh).
# shellcheck source=scripts/wsl/sync-tree.sh
. "$REPO/scripts/wsl/sync-tree.sh"
sync_tree "$REPO" "$DIR" --exclude infra/docker/docker-compose.dev.yml
cd "$DIR/infra/docker"

# 2. Development configuration (generated once). Redis is the default cache: GATEWAY_TOKEN_CACHE and
#    the Redis URLs are left to docker-compose.yml.
if [ ! -f .env ]; then
  rnd() { openssl rand -hex "${1:-24}"; }
  cat > .env <<EOF
POSTGRES_USER=thermis
POSTGRES_PASSWORD=$(rnd 16)
POSTGRES_DB_NAME=thermis
POSTGRES_HOST=postgres
# The development Postgres container has no TLS.
POSTGRES_SSLMODE=disable
HYDRA_SECRETS_SYSTEM=$(rnd 24)
HYDRA_SECRETS_COOKIE=$(rnd 24)
# Local stack on http://: Hydra needs --dev here (never in staging or production).
HYDRA_SERVE_FLAGS=--dev
HYDRA_ISSUER=http://localhost:4444
HYDRA_LOGIN_URL=http://localhost:3001/login
HYDRA_CONSENT_URL=http://localhost:3001/consent
HYDRA_LOGOUT_URL=http://localhost:3001/logout
HYDRA_ERROR_URL=http://localhost:3001/error
HYDRA_POST_LOGOUT_URL=http://localhost:3001/logged-out
HYDRA_CORS_ORIGINS=http://localhost:3000
PORTAL_ORIGIN=http://localhost:3000
AUTH_APP_PUBLIC_URL=http://localhost:3001
PUBLISH_HOST=127.0.0.1
AUTH_COOKIE_SECRET=$(openssl rand -base64 32)
THERMIS_ENCRYPTION_KEYS=k1:$(openssl rand -base64 32)
INTERNAL_SERVICE_TOKEN=$(rnd 32)
TOKEN_HOOK_KEY=$(rnd 32)
ADMIN_PORTAL_CLIENT_SECRET=$(rnd 24)
BOOTSTRAP_ADMIN_EMAIL=admin@thermis.local
BOOTSTRAP_ADMIN_PASSWORD=${THERMIS_DEV_ADMIN_PASSWORD:-$(rnd 12)}
REDIS_PASSWORD=$(rnd 32)
CACHE_KEY_SECRET=$(rnd 24)
LOG_LEVEL=info
EOF
  echo "generated $DIR/infra/docker/.env (development secrets)"
fi

cat > docker-compose.dev.yml <<'EOF'
# Development only (scripts/dev/wsl/setup.sh): local Postgres, Hydra admin on 127.0.0.1, builds on the
# host network.
services:
  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB_NAME}
    volumes:
      - ./postgres-init.sql:/docker-entrypoint-initdb.d/10-hydra.sql:ro
      - dev-pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB_NAME}"]
      interval: 2s
      retries: 30
  hydra-migrate:
    depends_on:
      postgres: { condition: service_healthy }
  hydra:
    ports: ["127.0.0.1:4445:4445"]
    build: { network: host }
  gateway:
    build: { network: host }
  api-migrate:
    build: { network: host }
  api:
    build: { network: host }
  auth:
    build: { network: host }
  portal:
    build: { network: host }
  redis:
    build: { network: host }
volumes:
  dev-pgdata:
EOF

# 3. Build and start (only what changed is rebuilt and recreated).
C="docker compose -p thermis-dev -f docker-compose.yml -f docker-compose.dev.yml"
$C config -q
echo "== build $(date +%T)"
$C build
$C up -d --remove-orphans
for _ in $(seq 1 90); do
  h=$($C ps --format '{{.Service}}={{.Health}}' api auth gateway redis 2>/dev/null | sort | tr '\n' ' ')
  [ "$h" = "api=healthy auth=healthy gateway=healthy redis=healthy " ] && break
  sleep 2
done
$C ps -a --format '{{.Service}}\t{{.State}}\t{{.Status}}'
cat <<EOF

Portal   http://localhost:3000   $(grep '^BOOTSTRAP_ADMIN_EMAIL=' .env | cut -d= -f2-) / $(grep '^BOOTSTRAP_ADMIN_PASSWORD=' .env | cut -d= -f2-)
Login    http://localhost:3001
Issuer   http://localhost:4444
Token cache: $($C exec -T gateway printenv TOKEN_CACHE 2>/dev/null || echo "?") (Redis)

From Windows, the ports answer while a WSL session is open: keep one open, e.g.
  bash $REPO/scripts/dev/wsl/compose.sh logs -f
EOF
