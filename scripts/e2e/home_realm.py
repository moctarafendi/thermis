"""E2E: e-mail-first sign-in (home-realm discovery, the port of the Duende login page) and
two single-page applications sharing one Thermis SSO session.

Sets up through the management API:
  - the mock upstream IdP as an identity provider (stand-in for Entra ID / B2C),
  - e-mail domains: mock-corp.test -> that provider, retired.test -> inactive,
  - "Test App A" / "Test App B": SPA (public client + PKCE) on localhost:5174 / 5175.
Then drives the login app like a browser and checks every branch of the decision.
Requires the local stack (Hydra, API, auth app) and tools/mock-idp.
Prints the client IDs for dummy-dashboard/ory-app-a and ory-app-b at the end."""
import base64, hashlib, json, os, re, secrets, sys, urllib.parse, urllib.request
sys.path.insert(0, os.path.dirname(__file__))
from browser import Browser, form_fields, text
from mfa import complete_mfa

ROOT = os.path.join(os.path.dirname(__file__), "../..")
def envfile(p):
    return dict(l.strip().split("=", 1) for l in open(os.path.join(ROOT, p)) if "=" in l and not l.startswith("#"))
api_env, idp_env = envfile("apps/backend-api/.env"), envfile(".env.local-mock-idp")
API, HYDRA, LOGIN = "http://localhost:4000/api", "http://localhost:4444", "http://localhost:3001"
ok = lambda m: print(f"  ✓ {m}")

# ── administrator session ──
admin = Browser(rewrite={"http://localhost:3000/api/": "http://localhost:4000/api/"})
_, _, page = admin.go(f"{API}/auth/login")
st, u, pg = admin.go(f"{LOGIN}/login/local", {**form_fields(page), "email": api_env["BOOTSTRAP_ADMIN_EMAIL"], "password": api_env["BOOTSTRAP_ADMIN_PASSWORD"]})
complete_mfa(admin, st, u, pg, form_fields)
csrf = json.loads(admin.request(f"{API}/auth/me")[2])["csrfToken"]

def call(method, path, body=None):
    req = urllib.request.Request(API + path, data=json.dumps(body).encode() if body is not None else None, method=method,
                                 headers={"content-type": "application/json", "x-csrf-token": csrf, "origin": "http://localhost:3000"})
    try:
        r = admin.opener.open(req); raw = r.read().decode(); return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode(); return e.code, (json.loads(raw) if raw else None)
ok("admin signed in")

# ── clean previous runs ──
for d in call("GET", "/email-domains")[1]:
    if d["domain"] in ("mock-corp.test", "retired.test"):
        call("DELETE", f"/email-domains/{d['id']}")
apps = call("GET", "/applications?pageSize=100")[1]["items"]
for a in apps:
    if a["name"] in ("Test App A", "Test App B"):
        call("DELETE", f"/applications/{a['id']}")
for p in call("GET", "/identity-providers")[1]:
    if p["slug"] == "mock-corp":
        for a in call("GET", f"/identity-providers/{p['id']}")[1]["applications"]:
            call("DELETE", f"/applications/{a['id']}")
        call("DELETE", f"/identity-providers/{p['id']}")

# ── provider + domains ──
s, idp = call("POST", "/identity-providers", {
    "type": "GENERIC_OIDC", "name": "Mock Astra AD (dev)", "slug": "mock-corp", "status": "ACTIVE",
    "mode": "discovery", "discoveryUrl": "http://localhost:5556/.well-known/openid-configuration",
    "clientId": "thermis-federation", "clientSecret": idp_env["MOCK_IDP_CLIENT_SECRET"],
    "scopes": ["openid", "email", "profile"], "loginButtonLabel": "Mock Astra SSO",
    "passwordResetUrl": "http://localhost:5556/password-reset",
})
assert s == 201 and idp["passwordResetUrl"] == "http://localhost:5556/password-reset", idp
ok("provider created with a password reset URL")

s, err = call("POST", "/email-domains", {"domain": "budi@mock-corp.test", "providerId": idp["id"]})
assert s in (400, 422), err
s, dom = call("POST", "/email-domains", {"domain": "@Mock-Corp.TEST", "providerId": idp["id"], "groupLabel": "AIHO-SO"})
assert s == 201 and dom["domain"] == "mock-corp.test", dom
s, dup = call("POST", "/email-domains", {"domain": "mock-corp.test", "providerId": idp["id"]})
assert s == 409, dup
s, _ = call("POST", "/email-domains", {"domain": "retired.test", "providerId": idp["id"], "isActive": False})
assert s == 201
ok("e-mail domains: validation, normalisation (@Mock-Corp.TEST -> mock-corp.test), duplicates refused")

# ── two SPAs ──
# Local accounts sign in to the admin portal only, so the SPAs get just the upstream provider.
def register_spa(name, port):
    origin = f"http://localhost:{port}"
    s, reg = call("POST", "/applications", {
        "general": {"name": name, "type": "SPA", "owner": "IT", "businessDomain": "SSO test", "environment": "DEVELOPMENT"},
        "oauth": {"tokenEndpointAuthMethod": "none", "grantTypes": ["authorization_code"],
                  "redirectUris": [f"{origin}/callback"], "postLogoutRedirectUris": [f"{origin}/"], "allowedCorsOrigins": [origin],
                  "scopes": ["openid", "profile", "email"], "requireConsent": False, "requirePkce": True},
        "identityProviders": {"providerIds": [idp["id"]], "defaultProviderId": idp["id"]},
    })
    assert s == 201, reg
    assert not reg.get("clientSecret"), "an SPA must not receive a client secret"
    return reg["clientId"], origin
client_a, origin_a = register_spa("Test App A", 5174)
client_b, origin_b = register_spa("Test App B", 5175)
ok(f"SPAs registered as public clients (no secret): A={client_a}, B={client_b}")

# ── end user ──
def authorize(user, client_id, origin, extra=None):
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    q = {"client_id": client_id, "response_type": "code", "redirect_uri": f"{origin}/callback", "scope": "openid profile email",
         "state": secrets.token_urlsafe(16), "nonce": secrets.token_urlsafe(16), "code_challenge": challenge, "code_challenge_method": "S256", **(extra or {})}
    stop = lambda u: u.startswith(f"{origin}/callback")
    status, url, page = user.go(f"{HYDRA}/oauth2/auth?{urllib.parse.urlencode(q)}", stop=stop)
    return url, page, verifier, stop

user = Browser()
url, page, verifier, stop = authorize(user, client_a, origin_a)
assert 'action="/login/identify"' in page and "Use your company e-mail address" in page, text(page)[:300]
assert 'action="/login/local"' not in page, "the local form must not be shown before the e-mail step"
assert "Sign in with a local account" not in page, "local accounts sign in to the admin portal only"
ok("login page is e-mail first (home-realm discovery), without a local-account sign-in")
fields = form_fields(page)

def identify(email, action="login", stop=None):
    return user.go(f"{LOGIN}/login/identify", {**fields, "email": email, "action": action}, stop=stop)

_, _, p = identify("budi")
assert "Enter a valid e-mail address" in p
_, _, p = identify("budi@retired.test")
assert "Invalid e-mail domain" in p, text(p)[:300]
INVALID_DOMAIN = "Invalid e-mail domain. Use your company e-mail address."
_, _, p = identify("admin@thermis.local")
assert INVALID_DOMAIN in p and 'name="password"' not in p and 'action="/login/local"' not in p, text(p)[:300]
_, _, p = identify("admin@thermis.local", "forgot")
assert INVALID_DOMAIN in p, text(p)[:300]
ok("invalid e-mail / inactive / unregistered domain refused (no local password step outside the portal)")

s, h, _ = user.request(f"{LOGIN}/login/identify", {**fields, "email": "alice@mock-corp.test", "action": "forgot"})
assert s == 303 and h["Location"] == "http://localhost:5556/password-reset", (s, h["Location"])
s, h, _ = user.request(f"{LOGIN}/login/password-reset/return")
assert s == 303 and h["Location"].startswith("/login?login_challenge="), (s, h.get("Location"))
ok("forgot password -> provider reset page; return URL resumes the same sign-in")

status, url, page = identify("Alice@Mock-Corp.test", stop=lambda u: u.startswith("http://localhost:5556/"))
assert url.startswith("http://localhost:5556/") and "login_hint=alice%40mock-corp.test" in url, url
ok("mapped domain -> redirected to the provider with login_hint")
status, url, page = user.go(url, stop=stop)
for _ in range(4):
    if not url.startswith("http://localhost:5556/") or "<form" not in page:
        break
    action = re.search(r'<form[^>]+action="([^"]+)"', page).group(1)
    data = form_fields(page)
    if 'name="login"' in page:
        data.update({"login": "alice", "password": "irrelevant"})
    status, url, page = user.go(urllib.parse.urljoin(url, action), data, stop=stop)
assert url.startswith(f"{origin_a}/callback?code="), (url, text(page)[:300])
ok("upstream sign-in done; no consent screen for the first-party SPA; code delivered to App A")

code = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(url).query))["code"]
req = urllib.request.Request(f"{HYDRA}/oauth2/token", method="POST", headers={"origin": origin_a, "content-type": "application/x-www-form-urlencoded"},
                             data=urllib.parse.urlencode({"grant_type": "authorization_code", "code": code, "redirect_uri": f"{origin_a}/callback", "client_id": client_a, "code_verifier": verifier}).encode())
r = urllib.request.urlopen(req)
tokens, cors = json.loads(r.read()), r.headers.get("access-control-allow-origin")
claims = json.loads(base64.urlsafe_b64decode(tokens["id_token"].split(".")[1] + "=="))
assert claims["email"] == "alice@mock-corp.test" and claims["aud"] == [client_a], claims
assert cors == origin_a, f"token endpoint did not allow CORS for {origin_a} (got {cors!r}) - enable serve.public.cors in hydra.yml"
ok(f"public client redeemed the code with PKCE (no secret); CORS allowed for {origin_a}; id_token email={claims['email']}")

url, page, *_ = authorize(user, client_b, origin_b)
assert url.startswith(f"{origin_b}/callback?code="), (url, text(page)[:200])
ok("App B signed in silently through the Thermis SSO session")

print("HOME-REALM E2E PASSED")
print(json.dumps({"VITE_OIDC_CLIENT_ID (ory-app-a)": client_a, "VITE_OIDC_CLIENT_ID (ory-app-b)": client_b}, indent=2))
