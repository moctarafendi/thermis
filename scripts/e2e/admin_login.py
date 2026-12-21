"""E2E: administrator signs in to the portal API through Hydra + the Thermis login app."""
import json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from browser import Browser, form_fields, text
from mfa import complete_mfa

env = dict(l.strip().split("=", 1) for l in open(os.path.join(os.path.dirname(__file__), "../../apps/backend-api/.env")) if "=" in l and not l.startswith("#"))
# The portal (port 3000) proxies /api to the API (port 4000); talk to the API directly here.
b = Browser(rewrite={"http://localhost:3000/api/": "http://localhost:4000/api/"})

status, url, page = b.go("http://localhost:4000/api/auth/login?returnTo=/applications")
assert "/login?login_challenge=" in url, (status, url)
assert "Thermis Admin Portal" in page and 'name="password"' in page, text(page)[:300]
fields = form_fields(page)

# wrong password first
status, url, page = b.go("http://localhost:3001/login/local", {**fields, "email": env["BOOTSTRAP_ADMIN_EMAIL"], "password": "wrong-password"})
assert status == 401 and "Incorrect e-mail or password" in page, (status, text(page)[:200])

fields = form_fields(page)
status, url, page = b.go("http://localhost:3001/login/local", {**fields, "email": env["BOOTSTRAP_ADMIN_EMAIL"], "password": env["BOOTSTRAP_ADMIN_PASSWORD"]})
status, url, page = complete_mfa(b, status, url, page, form_fields)
print("final:", status, url)
print("trail:", " -> ".join(f"{s} {u}" for s, u in b.trail[-8:]))
status, _, me = b.request("http://localhost:4000/api/auth/me")
me = json.loads(me)
assert status == 200, me
print("me:", me["email"], me["roles"], f"{len(me['permissions'])} permissions", "csrf:", "yes" if me["csrfToken"] else "no")
