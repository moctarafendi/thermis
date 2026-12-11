#!/usr/bin/env bash
# Shared helpers for run.sh, chaos.sh and verify.sh (sourced; expects $REPO, $DIR, $C, $TOKEN_POOL and
# the current directory $DIR/infra/docker).

ADMIN_URL=http://127.0.0.1:4445
TEST_REDIRECT_URI=https://loadtest.thermis.test/callback
SECRET_FILE="$DIR/.lt-code-secret"

valkey() { docker exec thermis-valkey-1 sh -c "valkey-cli -a \"\$VALKEY_PASSWORD\" --no-auth-warning $*"; }

wait_gateway() {
  for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:4444/.well-known/openid-configuration 2>/dev/null && return 0; sleep 1; done
  return 1
}

# OAuth client of the k6 login flow, registered in Hydra directly (test stack only). The token hook
# leaves tokens of clients unknown to Thermis unchanged, so no portal session is needed.
ensure_test_client() {
  for _ in $(seq 1 30); do curl -fsS -o /dev/null "$ADMIN_URL/health/ready" 2>/dev/null && break; sleep 2; done
  if [ -s "$SECRET_FILE" ] && curl -fsS -o /dev/null "$ADMIN_URL/admin/clients/lt-code"; then return 0; fi
  curl -s -o /dev/null -X DELETE "$ADMIN_URL/admin/clients/lt-code"
  openssl rand -hex 24 > "$SECRET_FILE"
  curl -fsS -o /dev/null -X POST "$ADMIN_URL/admin/clients" -H 'content-type: application/json' -d "{
    \"client_id\": \"lt-code\", \"client_secret\": \"$(cat "$SECRET_FILE")\",
    \"grant_types\": [\"authorization_code\", \"refresh_token\"], \"response_types\": [\"code\"],
    \"scope\": \"openid profile email offline_access\", \"redirect_uris\": [\"$TEST_REDIRECT_URI\"],
    \"token_endpoint_auth_method\": \"client_secret_basic\" }" || { rm -f "$SECRET_FILE"; echo "client registration failed" >&2; return 1; }
  echo "client lt-code registered"
}

# run_k6 <results dir relative to the repo> [extra k6 args...]: the resource scenario against localhost.
# GATEWAY must be the issuer's host (localhost): Hydra's CSRF cookie is set for it.
run_k6() {
  local out=$1
  shift
  docker run --rm --network host --cpuset-cpus 2,3 -v "$REPO:/repo" -w /repo grafana/k6:latest run --quiet "$@" \
    -e GATEWAY=http://localhost:4444 -e HYDRA_ADMIN="$ADMIN_URL" \
    -e CODE_CLIENT_ID=lt-code -e CODE_CLIENT_SECRET="$(cat "$SECRET_FILE")" \
    -e SCENARIO=resource -e TOKEN_POOL="$TOKEN_POOL" -e ABORT_ON_FAIL=0 -e OUT_DIR="$out" \
    scripts/loadtest/thermis.k6.js
}
