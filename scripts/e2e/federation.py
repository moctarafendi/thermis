"""E2E: admin registers an upstream OIDC provider + application through the management API,
then an end user signs in to that application via Hydra -> Thermis login app -> upstream IdP,
and the tokens Hydra issues are validated. Requires the local stack and tools/mock-idp."""
import base64, hashlib, json, os, re, secrets, sys, urllib.parse
sys.path.insert(0, os.path.dirname(__file__))
from browser import Browser, form_fields, text
from mfa import complete_mfa

ROOT = os.path.join(os.path.dirname(__file__), "../..")
def envfile(p):
    return dict(l.strip().split("=", 1) for l in open(os.path.join(ROOT, p)) if "=" in l and not l.startswith("#"))
api_env, idp_env = envfile("apps/backend-api/.env"), envfile(".env.local-mock-idp")
API = "http://localhost:4000/api"
HYDRA = "http://localhost:4444"
APP_REDIRECT = "http://localhost:8765/callback"
ok = lambda m: print(f"  ✓ {m}")

# ── 1. administrator session ──
admin = Browser(rewrite={"http://localhost:3000/api/": "http://localhost:4000/api/"})
_, _, page = admin.go(f"{API}/auth/login")
st, u, pg = admin.go("http://localhost:3001/login/local", {**form_fields(page), "email": api_env["BOOTSTRAP_ADMIN_EMAIL"], "password": api_env["BOOTSTRAP_ADMIN_PASSWORD"]})
complete_mfa(admin, st, u, pg, form_fields)
csrf = json.loads(admin.request(f"{API}/auth/me")[2])["csrfToken"]

def call(method, path, body=None):
    import urllib.request
    req = urllib.request.Request(API + path, data=json.dumps(body).encode() if body is not None else None, method=method,
                                 headers={"content-type": "application/json", "x-csrf-token": csrf, "origin": "http://localhost:3000"})
    try:
        r = admin.opener.open(req); raw = r.read().decode(); return r.status, (json.loads(raw) if raw else None)
    except Exception as e:  # urllib.error.HTTPError
        raw = e.read().decode(); return e.code, (json.loads(raw) if raw else None)
ok("admin signed in")

# ── 2. identity provider: discover, test before saving, create, test ──
s, disc = call("POST", "/identity-providers/discover", {"type": "GENERIC_OIDC", "discoveryUrl": "http://localhost:5556/.well-known/openid-configuration"})
assert s == 200 and disc["metadata"]["issuer"] == "http://localhost:5556", disc
ok(f"discovery validated: {', '.join(c['id'] + '=' + c['status'] for c in disc['checks'])}")

s, bad = call("POST", "/identity-providers/discover", {"type": "GENERIC_OIDC", "discoveryUrl": "https://169.254.169.254/.well-known/openid-configuration"})
assert s == 200 and bad["metadata"] is None and "not publicly routable" in bad["checks"][0]["detail"], bad
ok("SSRF attempt to metadata IP refused")

provider = {
    "type": "GENERIC_OIDC", "name": "Mock Corp (dev)", "slug": "mock-corp", "status": "ACTIVE", "tenant": "Mock Corp",
    "mode": "discovery", "discoveryUrl": "http://localhost:5556/.well-known/openid-configuration",
    "clientId": "thermis-federation", "clientSecret": idp_env["MOCK_IDP_CLIENT_SECRET"], "tokenEndpointAuthMethod": "client_secret_post",
    "scopes": ["openid", "email", "profile", "groups"], "claimMappings": [{"sourceClaim": "groups", "targetClaim": "groups"}],
    "loginButtonLabel": "Mock Corp SSO",
}
s, draft = call("POST", "/identity-providers/test", {**provider, "clientSecret": "wrong-secret"})
creds = next(c for c in draft["checks"] if c["id"] == "client_credentials")
assert creds["status"] == "fail", draft
ok(f"draft test detects a wrong secret: {creds['detail']}")

existing = [p for p in call("GET", "/identity-providers")[1] if p["slug"] == "mock-corp"]
for p in existing:
    for d in call("GET", "/email-domains")[1]:
        if d["providerId"] == p["id"]:
            call("DELETE", f"/email-domains/{d['id']}")
    for a in call("GET", f"/identity-providers/{p['id']}")[1]["applications"]:
        call("DELETE", f"/applications/{a['id']}")
    call("DELETE", f"/identity-providers/{p['id']}")
s, idp = call("POST", "/identity-providers", provider)
assert s == 201, idp
assert "clientSecret" not in json.dumps(idp) or idp["oidc"]["hasClientSecret"] is True
ok(f"provider created (secret stored encrypted, callback {idp['callbackUrl']})")
s, health = call("POST", f"/identity-providers/{idp['id']}/test")
assert health["status"] in ("HEALTHY", "DEGRADED"), health
ok(f"saved provider test: {health['status']} ({', '.join(c['id'] + '=' + c['status'] for c in health['checks'])})")

# ── 3. application assigned to the provider ──
resources = call("GET", "/api-resources")[1]
customer = next(r for r in resources if r["name"] == "Customer API")
local = next(p for p in call("GET", "/identity-providers")[1] if p["type"] == "LOCAL")
application = {
    "general": {"name": "Fleet Portal (e2e)", "type": "WEB", "owner": "Fleet Team", "businessDomain": "Vehicle", "environment": "DEVELOPMENT"},
    "oauth": {"tokenEndpointAuthMethod": "client_secret_basic", "grantTypes": ["authorization_code", "refresh_token"],
              "redirectUris": [APP_REDIRECT], "scopes": ["openid", "profile", "email", "offline_access", "customer.read"],
              "audiences": [customer["id"]], "requireConsent": True, "requirePkce": True},
    "identityProviders": {"providerIds": [idp["id"], local["id"]], "defaultProviderId": idp["id"]},
    "token": {"claims": [{"claimName": "tenant", "source": "STATIC", "value": "fleet", "target": "BOTH"},
                         {"claimName": "teams", "source": "USER_CLAIM", "value": "groups", "target": "ID_TOKEN"}]},
}
# Local accounts sign in to the admin portal only: any other application refuses the LOCAL provider.
s, err = call("POST", "/applications", application)
assert s == 422, (s, err)
application["identityProviders"] = {"providerIds": [idp["id"]], "defaultProviderId": idp["id"]}
s, reg = call("POST", "/applications", application)
assert s == 201, reg
client_id, client_secret, app_id = reg["clientId"], reg["clientSecret"], reg["application"]["id"]
ok(f"application registered, client_id {client_id[:8]}…, secret shown once")

# ── 4. end user: authorization code + PKCE through the whole chain ──
def authorize(user):
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state, nonce = secrets.token_urlsafe(16), secrets.token_urlsafe(16)
    q = urllib.parse.urlencode({"client_id": client_id, "response_type": "code", "redirect_uri": APP_REDIRECT, "scope": "openid profile email offline_access customer.read",
                                "state": state, "nonce": nonce, "code_challenge": challenge, "code_challenge_method": "S256", "audience": customer["audience"]})
    stop_at_app = lambda u: u.startswith(APP_REDIRECT)
    status, url, page = user.go(f"{HYDRA}/oauth2/auth?{q}", stop=stop_at_app)
    return status, url, page, verifier, state, stop_at_app

user = Browser()
status, url, page, verifier, state, stop = authorize(user)
# The only assigned provider (no e-mail domains, no local accounts) is chosen without a choice page.
assert any(loc == "http://localhost:3001/login/federate" for _, loc in user.trail), user.trail
assert url.startswith("http://localhost:5556/interaction/"), (url, text(page)[:300])
assert "Sign in with a local account" not in page and 'action="/login/local"' not in page
ok("login app went straight to the only assigned provider; no local-account sign-in outside the portal")
# drive the upstream IdP's own interaction screens (login, then its consent)
for _ in range(4):
    if not url.startswith("http://localhost:5556/") or "<form" not in page:
        break
    action = re.search(r'<form[^>]+action="([^"]+)"', page).group(1)
    data = form_fields(page)
    if 'name="login"' in page:
        data.update({"login": "alice", "password": "irrelevant"})
    status, url, page = user.go(urllib.parse.urljoin(url, action), data, stop=stop)
assert "Allow access?" in page, (status, url, text(page)[:400])
assert "Read customer data" in page and "alice@mock-corp.test" in page
ok("upstream login validated; Thermis consent screen lists scopes for alice@mock-corp.test")
fields = form_fields(page)
status, url, page = user.go("http://localhost:3001/consent", {**fields, "remember": "1", "decision": "allow"}, stop=stop)
assert url.startswith(APP_REDIRECT), (status, url, text(page)[:300])
params = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(url).query))
assert params["state"] == state and "code" in params
ok("Hydra redirected back to the application with an authorization code")

# ── 5. token exchange at Hydra ──
import urllib.request
def token_request(data):
    req = urllib.request.Request(f"{HYDRA}/oauth2/token", data=urllib.parse.urlencode(data).encode(), method="POST",
                                 headers={"authorization": "Basic " + base64.b64encode(f"{urllib.parse.quote(client_id)}:{urllib.parse.quote(client_secret)}".encode()).decode()})
    try:
        r = urllib.request.urlopen(req); return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())
s, tokens = token_request({"grant_type": "authorization_code", "code": params["code"], "redirect_uri": APP_REDIRECT, "code_verifier": verifier})
assert s == 200, tokens
claims = json.loads(base64.urlsafe_b64decode(tokens["id_token"].split(".")[1] + "=="))
assert claims["iss"] == HYDRA and claims["aud"] == [client_id], claims
assert claims["email"] == "alice@mock-corp.test" and claims["email_verified"] is True and claims["name"] == "Alice Mock", claims
assert claims["tenant"] == "fleet" and claims["teams"] == ["engineering", "fleet"], claims
assert "refresh_token" in tokens
ok(f"Hydra-issued ID token: sub={claims['sub'][:8]}…, email, name, tenant=fleet, teams={claims['teams']}")

s, intro = call("POST", "/security/introspect", {"token": tokens["access_token"]})
assert intro["active"] and intro["client_id"] == client_id and customer["audience"] in intro["aud"], intro
assert intro["ext"]["tenant"] == "fleet" and intro["ext"]["idp"] == "GENERIC_OIDC", intro
ok(f"access token introspected via management API: aud={intro['aud']}, ext={intro['ext']}")

s, refreshed = token_request({"grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]})
assert s == 200 and refreshed["refresh_token"] != tokens["refresh_token"], refreshed
s, reuse = token_request({"grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]})
assert s >= 400, reuse
ok("refresh token rotated by Hydra; reuse of the old refresh token rejected")

# ── 6. SSO: second authorization reuses the Hydra session, remembered consent ──
status, url, page, verifier2, state2, stop = authorize(user)
assert url.startswith(APP_REDIRECT), (url, text(page)[:200])
ok("second sign-in completed silently via Hydra SSO session + remembered consent")

# ── 7. disabled application is blocked at login and at the token endpoint ──
s, _ = call("POST", f"/applications/{app_id}/disable", {"reason": "e2e"})
assert s == 200
s, after = token_request({"grant_type": "refresh_token", "refresh_token": refreshed["refresh_token"]})
assert s >= 400, after
status, url, page, *_ = authorize(Browser())
assert "Access denied" in page and "disabled" in page, text(page)[:300]
ok("disabled app: refresh denied by token hook, new logins show Access denied")
call("POST", f"/applications/{app_id}/enable")

dash = call("GET", "/dashboard")[1]
ok(f"dashboard: {dash['authentication']['last24h']} logins, {dash['tokens']['last24h']} tokens issued, {dash['tokens']['denied24h']} denied")
print("FEDERATION E2E PASSED")
