#!/usr/bin/env bash
# Post-deployment checks for https://stg-thermis.astra.co.id (read-only: GET/HEAD requests only).
#
#   ./smoke-test-staging.sh                          # public checks against the real hostname
#   BASE_URL=https://other.host ./smoke-test-staging.sh
#   CURL_OPTS="-k --resolve stg-thermis.astra.co.id:443:10.0.0.5" ./smoke-test-staging.sh   # before DNS exists
#
# Needs: bash, curl, python3.
set -u
BASE_URL="${BASE_URL:-https://stg-thermis.astra.co.id}"
BASE_URL="${BASE_URL%/}"
# shellcheck disable=SC2206
CURL=(curl -sS -m 15 ${CURL_OPTS:-})
pass=0; fail=0

ok()   { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail + 1)); }
check() { # description, expected, actual
  if [ "$2" = "$3" ]; then ok "$1 ($3)"; else bad "$1: expected '$2', got '$3'"; fi
}
code() { "${CURL[@]}" -o /dev/null -w '%{http_code}' "$@" 2>/dev/null || echo "000"; }

echo "Thermis staging smoke test: $BASE_URL"

echo "Portal"
c=$(code "$BASE_URL/")
case "$c" in 200|301|302|303|307|308) ok "GET / ($c)";; *) bad "GET / expected 2xx/3xx, got $c";; esac
check "GET /api/auth/me without session is 401 (reaches Management API through Next.js)" 401 "$(code "$BASE_URL/api/auth/me")"

echo "Backend Auth (/auth)"
check "GET /auth redirects to /auth/ (query kept)" "301 $BASE_URL/auth/?x=1" "$("${CURL[@]}" -o /dev/null -w '%{http_code} %{redirect_url}' "$BASE_URL/auth?x=1")"
body=$("${CURL[@]}" "$BASE_URL/auth/login" 2>/dev/null || true)   # no challenge -> 400 error page, still rendered by the app
if printf '%s' "$body" | grep -q 'href="/auth/static/styles.css"'; then ok "login page links /auth/static/styles.css"; else bad "login page does not link /auth/static/styles.css (is AUTH_APP_PUBLIC_URL set to $BASE_URL/auth?)"; fi
check "GET /auth/static/styles.css" 200 "$(code "$BASE_URL/auth/static/styles.css")"
check "GET /auth/health/live" 200 "$(code "$BASE_URL/auth/health/live")"

echo "OIDC gateway (root: /.well-known, /connect, /oauth2, /userinfo)"
doc=$("${CURL[@]}" "$BASE_URL/.well-known/openid-configuration" 2>/dev/null || true)
python3 - "$BASE_URL" "$doc" <<'PY' && ok "discovery document is consistent" || bad "discovery document is wrong (see above)"
import json, sys
base, raw = sys.argv[1], sys.argv[2]
try:
    d = json.loads(raw)
except Exception:
    print("    not JSON:", raw[:120]); sys.exit(1)
iss = base
want = {
    "issuer": iss,
    "authorization_endpoint": iss + "/connect/authorize",
    "token_endpoint": iss + "/connect/token",
    "userinfo_endpoint": iss + "/connect/userinfo",
    "jwks_uri": iss + "/.well-known/openid-configuration/jwks",
}
bad = {k: d.get(k) for k, v in want.items() if d.get(k) != v}
for k, got in bad.items():
    print(f"    {k}: expected {want[k]}, got {got}")
sys.exit(1 if bad else 0)
PY
check "GET jwks_uri" 200 "$(code "$BASE_URL/.well-known/openid-configuration/jwks")"
check "introspect rejects GET (gateway reached, 405)" 405 "$(code "$BASE_URL/connect/introspect")"
rid=$("${CURL[@]}" -o /dev/null -D - "$BASE_URL/.well-known/openid-configuration" 2>/dev/null | tr -d '\r' | sed -n 's/^[Xx]-[Rr]equest-[Ii][Dd]: *//p' | head -1)
if printf '%s' "$rid" | grep -Eq '^[0-9a-f]{32}$'; then ok "X-Request-Id comes from Nginx (\$request_id $rid)"; else bad "X-Request-Id is '$rid', expected the 32-hex \$request_id of Nginx (proxy_set_header X-Request-Id missing?)"; fi

echo "Backend Auth, Duende-compatible paths (root, case-insensitive)"
check "GET /api/PasswordHistory answers Ok (login app, not the Management API)" "Ok" "$("${CURL[@]}" "$BASE_URL/api/PasswordHistory" 2>/dev/null)"
check "GET /api/passwordhistory (lower case) answers Ok" "Ok" "$("${CURL[@]}" "$BASE_URL/api/passwordhistory" 2>/dev/null)"
check "GET /Account/ChangePassword without clientId renders the login app page" 200 "$(code "$BASE_URL/Account/ChangePassword")"
check "GET /Account/CallbackChangePassword without session is 400 (login app)" 400 "$(code "$BASE_URL/Account/CallbackChangePassword")"

echo "SAML bridge (/saml through the gateway, optional)"
saml=$("${CURL[@]}" -w '\n%{http_code}' "$BASE_URL/saml/metadata" 2>/dev/null || echo "000")
saml_code=${saml##*$'\n'}
case "$saml_code" in
  200) ok "GET /saml/metadata (200, bridge enabled)";;
  404) if printf '%s' "$saml" | grep -q '"not_found"'; then ok "GET /saml/metadata reaches the gateway (404: GATEWAY_SAML_BRIDGE_URL not set)"; else bad "GET /saml/metadata is the Portal's 404: the /saml/ location is missing in Nginx"; fi;;
  *) bad "GET /saml/metadata expected 200 or the gateway's 404, got $saml_code";;
esac

echo "Must NOT be exposed"
check "Hydra admin API" 404 "$(code "$BASE_URL/admin/clients")"
check "Hydra health" 404 "$(code "$BASE_URL/health/alive")"
check "Hydra version" 404 "$(code "$BASE_URL/version")"

echo "TLS"
host=${BASE_URL#https://}; host=${host%%/*}
if command -v openssl >/dev/null 2>&1 && [ -z "${CURL_OPTS:-}" ]; then
  if echo | openssl s_client -connect "$host:443" -servername "$host" -verify_hostname "$host" 2>/dev/null | grep -q 'Verify return code: 0'; then ok "certificate chain and hostname valid for $host"; else bad "certificate not valid for $host (missing SAN or incomplete chain?)"; fi
else
  echo "  skipped (CURL_OPTS set or openssl missing)"
fi

echo
echo "Result: $pass passed, $fail failed"
echo "Manual: from a machine OUTSIDE the Nginx/Docker private network, ports 3000, 3001, 4000, 4001, 4444, 4445 and 4446 of the Ory server must be unreachable (see README-STAGING.md, section 7)."
[ "$fail" -eq 0 ]
