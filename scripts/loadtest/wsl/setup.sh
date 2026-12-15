#!/usr/bin/env bash
# Prepares a disposable Thermis stack in WSL2 (Docker Engine) for the load tests, from the current
# working tree (uncommitted changes included). Run inside WSL:
#
#   bash /mnt/c/<path>/ory/scripts/loadtest/wsl/setup.sh
#
# THERMIS_LT_DIR (default ~/thermis-lt) holds a copy of the repository on the WSL filesystem (fast
# builds and bind mounts), its infra/docker/.env (generated test secrets, never production values) and
# docker-compose.loadtest.yml:
#   - Postgres 16 in a container (docker-compose.yml expects an external one)
#   - Hydra admin published on 127.0.0.1:4445 (the k6 login flow accepts login/consent there)
#   - the stack pinned to CPUs 0-1 (one 2-vCPU server); k6 and the monitor use CPUs 2-3
#   - image builds on the WSL host network: over a VPN the Docker bridge (MTU 1500) can stall large
#     package downloads without any error
# Needs: .wslconfig with processors=4 (or more), Docker Engine, rsync, python3, openssl.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
DIR=${THERMIS_LT_DIR:-$HOME/thermis-lt}
for c in docker rsync python3 openssl git; do command -v "$c" >/dev/null || { echo "missing: $c" >&2; exit 1; }; done
# A Windows checkout (/mnt/c) without core.longpaths lacks Hydra's long-named test snapshots
# (infra/hydra/README.md): stop here rather than at the image build.
# shellcheck source=scripts/vendor/vendor-lib.sh
. "$REPO/scripts/vendor/vendor-lib.sh"
case "$REPO" in /mnt/*) VENDOR_OS=MINGW vendor_require_longpaths "$REPO" || exit 1 ;; esac
[ "$(nproc)" -ge 4 ] || echo "warning: $(nproc) CPUs; the CPU split expects 4 (stack 0-1, k6 2-3)" >&2

# 1. Copy of the working tree. Windows checkouts have CRLF line endings and every file looks executable
#    under /mnt/c; both change Docker's cache keys, so the repository's endings and modes are restored.
[ -d "$DIR/.git" ] || git clone -q "$REPO" "$DIR"
rsync -a --delete \
  --exclude .git/ --exclude node_modules/ --exclude .tools/ --exclude .next/ --exclude dist/ \
  --exclude scripts/loadtest/results/ --exclude '*.log' \
  --exclude infra/docker/.env --exclude infra/docker/docker-compose.loadtest.yml --exclude .lt-code-secret \
  "$REPO/" "$DIR/"
cd "$DIR"
# infra/redis/source and infra/hydra/source are kept byte for byte (.gitattributes -text, never
# converted) and have files with CR on purpose (Redis deps/lua/etc/luavs.bat, Hydra CHANGELOG.md):
# leave them as they are.
while IFS= read -r -d '' f; do
  case "$f" in infra/redis/source/* | infra/hydra/source/*) continue ;; esac
  grep -Iq $'\r' "$f" 2>/dev/null && sed -i 's/\r$//' "$f"
done < <(git ls-files -z; git ls-files -z --others --exclude-standard)
git ls-files -s | while read -r mode _ _ path; do
  [ -f "$path" ] || continue
  if [ "$mode" = 100755 ]; then chmod 755 "$path"; else chmod 644 "$path"; fi
done
git ls-files -z --others --exclude-standard | xargs -0 -r chmod 644
echo "working tree copied to $DIR"

# 2. Test configuration (generated once; delete the file to start over).
cd infra/docker
if [ ! -f .env ]; then
  rnd() { openssl rand -hex "${1:-24}"; }
  REDIS_PASSWORD=$(rnd 16)
  cat > .env <<EOF
POSTGRES_USER=thermis
POSTGRES_PASSWORD=$(rnd 16)
POSTGRES_DB_NAME=thermis
POSTGRES_HOST=postgres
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
AUTH_COOKIE_SECRET=$(openssl rand -base64 32)
THERMIS_ENCRYPTION_KEYS=k1:$(openssl rand -base64 32)
INTERNAL_SERVICE_TOKEN=$(rnd 32)
TOKEN_HOOK_KEY=$(rnd 32)
PORTAL_ORIGIN=http://localhost:3000
AUTH_APP_PUBLIC_URL=http://localhost:3001
ADMIN_PORTAL_CLIENT_SECRET=$(rnd 24)
BOOTSTRAP_ADMIN_EMAIL=admin@thermis.local
BOOTSTRAP_ADMIN_PASSWORD=$(rnd 12)
LOG_LEVEL=warn
GATEWAY_WORKERS=1
GATEWAY_TOKEN_CACHE=memory
REDIS_PASSWORD=$REDIS_PASSWORD
CACHE_STORE_URL=redis://:$REDIS_PASSWORD@redis:6379/0
CACHE_KEY_SECRET=$(rnd 24)
PUBLISH_HOST=127.0.0.1
# The load-test postgres container below has no TLS.
POSTGRES_SSLMODE=disable
EOF
  echo "generated $DIR/infra/docker/.env (test secrets)"
fi
# docker-compose.yml requires PUBLISH_HOST since 2026-12; add it to a .env generated before that.
grep -q '^PUBLISH_HOST=' .env || echo 'PUBLISH_HOST=127.0.0.1' >> .env
# docker-compose.yml defaults to sslmode=require since 2026-12; the local postgres has no TLS.
grep -q '^POSTGRES_SSLMODE=' .env || echo 'POSTGRES_SSLMODE=disable' >> .env

cat > docker-compose.loadtest.yml <<'EOF'
# Load test only (scripts/loadtest/wsl/setup.sh): local Postgres, Hydra admin on 127.0.0.1, the stack
# pinned to CPUs 0-1 (k6 uses 2-3), builds on the host network.
services:
  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB_NAME}
    command: ["postgres", "-c", "max_connections=300"]
    cpuset: "0,1"
    volumes:
      - ./postgres-init.sql:/docker-entrypoint-initdb.d/10-hydra.sql:ro
      - lt-pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB_NAME}"]
      interval: 2s
      retries: 30
  hydra-migrate:
    depends_on:
      postgres: { condition: service_healthy }
  hydra-janitor:
    profiles: [disabled]
  hydra:
    ports: ["127.0.0.1:4445:4445"]
    cpuset: "0,1"
    build: { network: host }
  gateway:
    cpuset: "0,1"
    build: { network: host }
  api-migrate:
    build: { network: host }
  api:
    cpuset: "0,1"
    build: { network: host }
  auth:
    cpuset: "0,1"
    build: { network: host }
  portal:
    cpuset: "0,1"
    build: { network: host }
  redis:
    cpuset: "0,1"
    build: { network: host }
volumes:
  lt-pgdata:
EOF

# 3. Build and start.
C="docker compose -f docker-compose.yml -f docker-compose.loadtest.yml --profile redis"
$C config -q
echo "== build $(date +%T)"
$C build api auth portal gateway redis hydra 2>&1 | grep -E "ERROR|failed|Built" || true
$C up -d --force-recreate postgres redis hydra gateway api auth portal 2>&1 | grep -E "Error|error|not met" || true
for _ in $(seq 1 90); do
  h=$($C ps --format '{{.Service}}={{.Health}}' api auth gateway 2>/dev/null | sort | tr '\n' ' ')
  [ "$h" = "api=healthy auth=healthy gateway=healthy " ] && break
  sleep 2
done
$C ps -a --format '{{.Service}}\t{{.State}}\t{{.Status}}'
