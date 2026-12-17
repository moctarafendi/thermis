#!/usr/bin/env bash
# Functional checks of the running test stack (setup.sh), against real containers and a real Redis:
#   1. container hardening (read-only, no capabilities, no-new-privileges, non-root gateway/Redis)
#   2. Hydra without --dev: plain HTTP inside the network, https issuer, Secure CSRF cookie
#   3. token cache revocation markers end to end: a session revoked through the management API is no
#      longer answered "active" by the gateway (store mode) after the 1-second memory layer, while a
#      token revoked directly in Hydra (no marker: the documented gap) still is
#
#   bash scripts/loadtest/wsl/verify.sh
set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
DIR=${THERMIS_LT_DIR:-$HOME/thermis-lt}
C="docker compose -f docker-compose.yml -f docker-compose.loadtest.yml --profile redis"
TOKEN_POOL=1
cd "$DIR/infra/docker" || { echo "run setup.sh first" >&2; exit 1; }
. "$REPO/scripts/loadtest/wsl/lib.sh" # absolute: the cd above breaks a relative $0
GW=http://localhost:4444
RU_ENC=https%3A%2F%2Floadtest.thermis.test%2Fcallback
pass=0; fail=0
ok() { echo "  PASS $*"; pass=$((pass + 1)); }
bad() { echo "  FAIL $*"; fail=$((fail + 1)); }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }

echo "== 1. Hardening"
for c in hydra-migrate hydra gateway api-migrate api auth portal redis; do
  r=$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.CapDrop}}|{{.HostConfig.SecurityOpt}}' "thermis-$c-1" 2>/dev/null)
  [ "$r" = "true|[ALL]|[no-new-privileges:true]" ] && ok "$c hardened (user $(docker inspect -f '{{.Config.User}}' "thermis-$c-1"))" || bad "$c not hardened ($r)"
done
for c in gateway redis; do
  uid=$(docker exec "thermis-$c-1" id -u)
  [ "$uid" != 0 ] && ok "$c runs as uid $uid" || bad "$c runs as root"
done
docker exec thermis-gateway-1 sh -c 'touch /etc/x 2>/dev/null' && bad "gateway root filesystem writable" || ok "gateway root filesystem read-only"
docker exec thermis-gateway-1 sh -c 'touch /tmp/x' && ok "gateway /tmp writable" || bad "gateway /tmp not writable"
for s in api auth gateway; do
  h=$($C ps --format '{{.Health}}' $s)
  [ "$h" = healthy ] && ok "$s healthy" || bad "$s $h"
done
code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/)
case "$code" in 200 | 307 | 308) ok "portal answers ($code)" ;; *) bad "portal $code" ;; esac

echo "== 2. Hydra without --dev"
docker rm -f hydra-nodev >/dev/null 2>&1
docker run -d --rm --name hydra-nodev -e DSN=memory -e URLS_SELF_ISSUER=https://thermis.test \
  -e URLS_LOGIN=https://thermis.test/auth/login -e URLS_CONSENT=https://thermis.test/auth/consent \
  -e SECRETS_SYSTEM="$(openssl rand -hex 16)" -p 127.0.0.1:14444:4444 -p 127.0.0.1:14445:4445 thermis-hydra:local serve all >/dev/null
for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:14445/health/ready 2>/dev/null && break; sleep 1; done
iss=$(curl -s http://127.0.0.1:14444/.well-known/openid-configuration | json 'd["issuer"]')
[ "$iss" = https://thermis.test ] && ok "public port over HTTP, issuer $iss" || bad "discovery: $iss"
curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:14445/admin/clients -H 'content-type: application/json' \
  -d '{"client_id":"c1","client_secret":"s3cret-s3cret","redirect_uris":["https://app.test/cb"],"grant_types":["authorization_code"],"response_types":["code"],"scope":"openid"}' | grep -q 201 && ok "admin API over HTTP" || bad "admin API"
cookie=$(curl -s -o /dev/null -D - "http://127.0.0.1:14444/oauth2/auth?client_id=c1&response_type=code&scope=openid&redirect_uri=https%3A%2F%2Fapp.test%2Fcb&state=abcdefgh123" -H 'X-Forwarded-Proto: https' | tr -d '\r' | grep -i '^set-cookie: ory_hydra_login_csrf' | head -1)
echo "$cookie" | grep -qi secure && ok "login CSRF cookie has Secure" || bad "login CSRF cookie without Secure"
echo "$cookie" | grep -q _dev_ && bad "dev cookie name" || ok "no _dev_ cookie"
docker rm -f hydra-nodev >/dev/null

echo "== 3. Revocation markers end to end (store mode, real Redis)"
GATEWAY_TOKEN_CACHE=store $C up -d --force-recreate --no-deps gateway >/dev/null 2>&1
wait_gateway
[ "$($C exec -T gateway sh -c 'echo $TOKEN_CACHE')" = store ] && ok "gateway in store mode" || bad "gateway not in store mode"
[ -n "$(docker exec thermis-api-1 printenv TOKEN_CACHE_STORE_URL)" ] && ok "api has TOKEN_CACHE_STORE_URL (writes markers)" || bad "api without TOKEN_CACHE_STORE_URL"
ensure_test_client || exit 1
SECRET=$(cat "$SECRET_FILE")
param() { sed -n "s/.*[?&]$1=\([^&]*\).*/\1/p"; }
login() { # subject -> access token, through the gateway; login/consent accepted in Hydra admin
  local jar verifier challenge loc r
  jar=$(mktemp)
  verifier=$(openssl rand -hex 32)
  challenge=$(printf %s "$verifier" | openssl dgst -sha256 -binary | base64 | tr '+/' '-_' | tr -d '=')
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' -c "$jar" -b "$jar" "$GW/connect/authorize?response_type=code&client_id=lt-code&redirect_uri=$RU_ENC&scope=openid%20offline_access&state=st$(openssl rand -hex 6)&nonce=no$(openssl rand -hex 6)&code_challenge=$challenge&code_challenge_method=S256")
  r=$(curl -s -X PUT "$ADMIN_URL/admin/oauth2/auth/requests/login/accept?login_challenge=$(echo "$loc" | param login_challenge)" -H 'content-type: application/json' -d "{\"subject\":\"$1\"}" | json 'd["redirect_to"]')
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' -c "$jar" -b "$jar" "$r")
  r=$(curl -s -X PUT "$ADMIN_URL/admin/oauth2/auth/requests/consent/accept?consent_challenge=$(echo "$loc" | param consent_challenge)" -H 'content-type: application/json' -d '{"grant_scope":["openid","offline_access"]}' | json 'd["redirect_to"]')
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' -c "$jar" -b "$jar" "$r")
  curl -s -u "lt-code:$SECRET" -d "grant_type=authorization_code&code=$(echo "$loc" | param code)&redirect_uri=$RU_ENC&code_verifier=$verifier" "$GW/connect/token" | json 'd["access_token"]'
  rm -f "$jar"
}
introspect() { curl -s -H "authorization: Bearer $1" -d "token=$2" "$GW/connect/introspect" | json 'd.get("active")'; }
TA=$(login verify-user-a); TB=$(login verify-user-b); TC=$(login verify-user-c)
[ -n "$TA" ] && [ -n "$TB" ] && [ -n "$TC" ] && ok "three users signed in (B is the introspection caller)" || { bad "login failed"; exit 1; }
[ "$(introspect "$TB" "$TA")" = True ] && ok "A active (fetched from Hydra, stored)" || bad "A not active"
[ "$(introspect "$TB" "$TC")" = True ] && ok "C active (fetched from Hydra, stored)" || bad "C not active"
n=$(rcli "--scan --pattern 'thermis:tc:v1:introspect:*'" | wc -l)
[ "$n" -ge 2 ] && ok "$n introspect entries in Redis" || bad "no entries in Redis ($n)"
# Admin session as scripts/loadtest/admin-session.mts creates it, then the portal's revoke call for A.
TOKEN=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
HASH=$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)
CSRF=$(printf %s "thermis-csrf:$TOKEN" | openssl dgst -sha256 -binary | base64 | tr '+/' '-_' | tr -d '=')
docker exec -i thermis-postgres-1 psql -q -U thermis -d thermis -v ON_ERROR_STOP=1 >/dev/null <<SQL
INSERT INTO "Administrator"(id,email,"displayName",status,subject,"updatedAt") VALUES (gen_random_uuid(),'verify-admin@thermis.test','Verify','ACTIVE','verify-admin',now()) ON CONFLICT (email) DO UPDATE SET status='ACTIVE';
INSERT INTO "AdministratorRole"("administratorId","roleId") SELECT a.id, r.id FROM "Administrator" a, "Role" r WHERE a.email='verify-admin@thermis.test' AND r.key='SUPER_ADMIN' ON CONFLICT DO NOTHING;
INSERT INTO "AdminSession"(id,"tokenHash","administratorId","expiresAt") SELECT gen_random_uuid(),'$HASH',id,now()+interval '1 hour' FROM "Administrator" WHERE email='verify-admin@thermis.test';
SQL
resp=$(docker exec thermis-api-1 wget -S -qO- --header="cookie: thermis_session=$TOKEN" --header="x-csrf-token: $CSRF" --header="origin: http://localhost:3000" --header="sec-fetch-site: same-origin" --header="content-type: application/json" --post-data='{"subject":"verify-user-a"}' http://127.0.0.1:4000/api/security/sessions/revoke 2>&1 | grep -E "HTTP/" | tail -1)
echo "$resp" | grep -qE " 20[04]" && ok "portal revoke of A accepted ($(echo $resp))" || bad "revoke call: $resp"
rcli "--scan --pattern 'thermis:tc:v1:rv:s:*'" | grep -q rv:s: && ok "revocation marker written by the api" || bad "no marker in Redis"
curl -s -o /dev/null -X DELETE "$ADMIN_URL/admin/oauth2/auth/sessions/consent?subject=verify-user-c&all=true" # C: Hydra only
sleep 1.2 # past the 1-second memory layer
[ "$(introspect "$TB" "$TA")" = False ] && ok "A inactive through the gateway 1.2 s after the portal revoke" || bad "A still active (stale cache)"
[ "$(introspect "$TB" "$TC")" = True ] && ok "C still answered from Redis (revoked in Hydra only: documented gap)" || bad "C unexpectedly inactive"
docker exec -i thermis-postgres-1 psql -q -U thermis -d thermis -c "DELETE FROM \"AdminSession\" WHERE \"tokenHash\"='$HASH';" >/dev/null
GATEWAY_TOKEN_CACHE=memory $C up -d --force-recreate --no-deps gateway >/dev/null 2>&1
echo
echo "Result: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
