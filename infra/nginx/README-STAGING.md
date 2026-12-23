# Thermis staging: dedicated Nginx reverse proxy

Public URL: **https://stg-thermis.astra.co.id** (one domain, one Nginx server block).

| Application | Public URL | Upstream | Prefix handling |
|---|---|---|---|
| Thermis Portal | `/` | `ORY_UPSTREAM_HOST:3000` | none |
| Management API | `/api/` | `ORY_UPSTREAM_HOST:3000` (Portal) → `api:4000` (Docker network) | `/api` kept, Next.js rewrite forwards it |
| Backend Auth | `/auth/` | `ORY_UPSTREAM_HOST:3001` | `/auth` stripped by Nginx; the app puts it back in every URL it emits |
| Backend Auth (Duende paths) | `/api/PasswordHistory`, `/Account/ChangePassword`, `/Account/CallbackChangePassword` | `ORY_UPSTREAM_HOST:3001` | none; case-insensitive regex location. The `/api/` location must not use `^~`, or this regex never matches |
| OIDC Gateway | `/.well-known/`, `/connect/`, `/oauth2/`, `/userinfo` | `ORY_UPSTREAM_HOST:4444` | none (forwarded unchanged); issuer is `https://stg-thermis.astra.co.id` (no path) |
| SAML bridge (optional) | `/saml/` | `ORY_UPSTREAM_HOST:4444` (gateway) → `saml-bridge:4600` (Docker network) | none; the gateway forwards `/saml/*` only when `GATEWAY_SAML_BRIDGE_URL` is set, otherwise 404 |

Files in this directory:

| File | Purpose |
|---|---|
| `stg-thermis.conf.template` | Nginx config for the staging server (placeholder `ORY_UPSTREAM_HOST`) |
| `stg-thermis.conf` | The template rendered for the current staging server (`ORY_UPSTREAM_HOST=10.248.163.171`); regenerate it from the template after every change |
| `staging.env.example` | The variables to set in `infra/docker/.env` (no secrets) |
| `smoke-test-staging.sh` | Read-only post-deployment checks |

## 1. Architecture

```text
Browser
   |
   v
https://stg-thermis.astra.co.id
   |
   v
Nginx (staging server) :443      <- TLS terminates here
   |
   +-- /          -> Portal        ORY_UPSTREAM_HOST:3000
   +-- /api/      -> Portal        ORY_UPSTREAM_HOST:3000
   |                  |-- Next.js rewrite --> api:4000          (Docker network only)
   +-- /auth/     -> Backend Auth  ORY_UPSTREAM_HOST:3001      (strip /auth)
   |                  |-- api:4001 (internal API), hydra:4445 (admin)
   +-- /api/PasswordHistory, /Account/ChangePassword, /Account/CallbackChangePassword
   |              -> Backend Auth  ORY_UPSTREAM_HOST:3001      (Duende paths, nothing stripped)
   +-- /connect/ /oauth2/ /.well-known/ /userinfo /saml/
   |              -> OIDC Gateway  ORY_UPSTREAM_HOST:4444      (nothing stripped)
                      |-- hydra:4446 (public)
                      |-- hydra:4445 (admin, introspection only; never proxied)
                      |-- saml-bridge:4600 (/saml/* only, when GATEWAY_SAML_BRIDGE_URL is set)
```

Never published through Nginx and never opened on the Ory server: Management API `4000`, internal API
`4001`, Hydra admin `4445`, Hydra public `4446`. In `docker-compose.yml` only `3000`, `3001` and `4444`
have `ports:` entries, and that is unchanged.

Nginx and Ory may be on the same server (`ORY_UPSTREAM_HOST=127.0.0.1`) or on two servers
(`ORY_UPSTREAM_HOST=<private IP of the Ory/Docker server>`).

### What the application code does about the prefixes

- **Backend Auth** (`apps/backend-auth`): Express routes stay `/login`, `/consent`, `/logout`, ...
  (Nginx strips `/auth`). The prefix is derived from `PUBLIC_URL` (`https://stg-thermis.astra.co.id/auth`)
  and added back to everything a browser follows: the stylesheet, form actions, links, and redirects
  (`src/public-path.ts`). The federation callback is rebuilt from the public URL
  (`/auth/federation/callback/{slug}`) for the code exchange; without that the IdP's `redirect_uri`
  check fails because Nginx removed `/auth` from `req.originalUrl`.
- **Management API** (`apps/backend-api`): the admin-portal login rewrites Hydra's public discovery URLs
  to the internal address. With a path-less issuer (current setup) this is a plain host swap. The helper
  (`src/modules/auth/backchannel.ts`) also strips an issuer path prefix, so an issuer such as
  `https://host/oidc` would keep working.
- **OIDC Gateway** and **Portal**: unchanged. The OIDC endpoints are published at the root of the domain
  (`/connect/*`, `/oauth2/*`, `/.well-known/*`, `/userinfo`); the Portal has no routes with those names.
  The gateway forwards native Hydra paths such as `/oauth2/auth` untouched, which Hydra needs because it
  redirects the browser to `{issuer}/oauth2/auth` after login/consent.

The issuer is `https://stg-thermis.astra.co.id`: discovery, the `iss` claim of ID tokens, userinfo and
introspection all carry exactly that string, so **use it without a path and without a trailing slash**.

## 2. Nginx installation (staging server)

Ubuntu/Debian:

```bash
sudo apt-get update && sudo apt-get install -y nginx
nginx -v                # any maintained 1.18+ works with this config
```

RHEL/Rocky/Alma: `sudo dnf install -y nginx`, and if SELinux is enforcing (symptom: `502` with
`Permission denied` in `error.log`):

```bash
sudo setsebool -P httpd_can_network_connect 1
```

## 3. Upstream configuration and enabling the site

```bash
cd infra/nginx

# 127.0.0.1 if Docker runs on this server, otherwise the Ory server's PRIVATE IP.
ORY_IP=10.x.x.x
sed "s/ORY_UPSTREAM_HOST/${ORY_IP}/g" stg-thermis.conf.template \
  | sudo tee /etc/nginx/sites-available/stg-thermis.conf >/dev/null

sudo ln -s /etc/nginx/sites-available/stg-thermis.conf /etc/nginx/sites-enabled/stg-thermis.conf
sudo nginx -t && sudo systemctl reload nginx
```

On distributions without `sites-available`/`sites-enabled`, write the rendered file to
`/etc/nginx/conf.d/stg-thermis.conf` instead. This file only adds its own `upstream thermis_stg_*`
groups and two `server` blocks for `stg-thermis.astra.co.id`; nothing else on the host changes. If the
host's default site listens on 80/443 with `default_server`, that is fine (this block matches by
`server_name`).

Design notes (all in the template's comments):

- `proxy_pass http://thermis_stg_auth/;` **ends with `/`**: Nginx replaces the matched prefix, so
  `/auth/login?x=1` reaches Express as `/login?x=1`. Every other `proxy_pass` (`/`, `/api/`, `/connect/`,
  `/oauth2/`, `/.well-known/`, `/userinfo`, `/saml/`, the Duende paths) has no URI part, so the path is
  forwarded unchanged.
- The Duende paths (`/api/PasswordHistory`, `/Account/ChangePassword`, `/Account/CallbackChangePassword`)
  use a case-insensitive regex location. Nginx checks regex locations after the longest prefix match
  **unless that prefix has `^~`**, so `location /api/` must stay without `^~`; otherwise
  `/api/PasswordHistory` goes to the Portal and Azure AD B2C gets a 404.
- `location = /auth` redirects to `/auth/` and keeps the query string.
- `proxy_redirect off`: upstreams already emit absolute public URLs.
- `X-Forwarded-For` is **overwritten** with `$remote_addr` (not appended with
  `$proxy_add_x_forwarded_for`). The apps use `TRUST_PROXY=uniquelocal`, which also trusts private
  addresses; with an appended chain, a client on the corporate network could forge `X-Forwarded-For`
  and dodge the per-IP rate limits. If another proxy or load balancer sits in front of this Nginx, use
  the `realip` module instead.
- `X-Request-Id` is set to Nginx's `$request_id` (32 hex characters, replacing any id sent by the
  client). The gateway, login app and API adopt it, write it in every log line and return it in the
  `X-Request-Id` response header; the portal writes it in its error log lines. The site's own access log
  (`/var/log/nginx/stg-thermis.access.log`, format `thermis_stg`) records it as `rid=`, together with the
  total time (`rt=`) and the upstream time (`urt=`), so a request a user reports can be followed from
  Nginx into `docker compose logs`. The `log_format` line sits at the top of the file, in the http context.
- Larger header buffers (`large_client_header_buffers 4 16k`, `proxy_buffer_size 16k`): Hydra
  login/consent challenges are long and travel in the URL; with default buffers you get 414/400 or
  `502 upstream sent too big header`.
- Timeouts: connect 5 s; read 60 s for portal, API and auth (the Entra code exchange happens inside the
  callback request), 30 s for OIDC (the gateway itself gives up on Hydra after 10 s).
- WebSocket upgrade headers are **not** configured: the production Next.js build does not use them
  (HMR exists only in `next dev`).
- Hydra's `/health/*` and `/version`, and any `/admin/*`, are simply not routed to the gateway (they hit
  the Portal and return its 404).
- Port 80 only redirects to HTTPS. If certificates are issued over HTTP-01, uncomment the
  `/.well-known/acme-challenge/` location, or delete the port-80 block if another component owns port 80.

## 4. SSL certificate requirements

The template uses the paths of the staging server:

```nginx
ssl_certificate     /etc/nginx/server.crt;
ssl_certificate_key /etc/nginx/server.key;
ssl_protocols TLSv1.2 TLSv1.3;
```

- `server.crt` must contain the leaf certificate **followed by the intermediate chain**.
- The certificate **must have `stg-thermis.astra.co.id` in its Subject Alternative Names** (an explicit
  entry or a matching wildcard such as `*.astra.co.id`). Browsers and OIDC/Entra clients ignore the CN.
  An old certificate of another host will give `ERR_CERT_COMMON_NAME_INVALID`.
- Browsers and every OAuth client that calls the OIDC endpoints must trust the issuing CA.

```bash
sudo install -m 644 server.crt /etc/nginx/server.crt
sudo install -m 600 server.key /etc/nginx/server.key

openssl x509 -in /etc/nginx/server.crt -noout -subject -enddate -ext subjectAltName
openssl x509 -in /etc/nginx/server.crt -noout -pubkey | openssl sha256   # these two lines
openssl pkey -in /etc/nginx/server.key -pubout        | openssl sha256   # must be equal
```

## 5. DNS requirements

- `stg-thermis.astra.co.id` (A and/or AAAA; the template listens on IPv4 and IPv6) → the **Nginx**
  server (or the load balancer in front of it), resolvable by every user of staging.
- Optional, containers: the `api` container fetches `https://stg-thermis.astra.co.id/.well-known/openid-configuration`
  to show the `/connect/*` endpoints on the application page. If the container cannot resolve/reach
  the hostname or does not trust the CA (`NODE_EXTRA_CA_CERTS`), it silently falls back to Hydra's
  native discovery and the portal lists the `/oauth2/*` paths instead; nothing else breaks.

## 6. Docker port requirements

Keep `infra/docker/docker-compose.yml` exactly as it is for the ports:

```yaml
gateway: ports: ["${PUBLISH_HOST}:4444:4444"]
auth:    ports: ["${PUBLISH_HOST}:3001:3001"]
portal:  ports: ["${PUBLISH_HOST}:3000:3000"]
```

- `PUBLISH_HOST` is required in `infra/docker/.env`; `docker compose` refuses to start without it.
  - Nginx on the same server: `PUBLISH_HOST=127.0.0.1`.
  - Nginx on another server (staging): the **private IP of the Docker host**, the same address as
    `ORY_UPSTREAM_HOST` (`PUBLISH_HOST=10.248.163.171`). `127.0.0.1` would refuse Nginx's connections;
    `0.0.0.0` would also listen on any public interface.
- Do **not** add ports for `api` (4000/4001) or `hydra` (4445/4446).
- Grafana (profile `observability`) listens on `127.0.0.1:3002` only; open it through an SSH tunnel.
- Container-to-container URLs stay internal and must not be replaced with the public hostname:
  `HYDRA_ADMIN_URL=http://hydra:4445`, `HYDRA_PUBLIC_URL=http://hydra:4446`,
  `INTERNAL_API_URL=http://api:4001`, `THERMIS_API_URL=http://api:4000`, `UPSTREAM_URL=http://hydra:4446`.

## 7. Firewall requirements

Nginx server: inbound `80` and `443` from the users' network; outbound to `ORY_UPSTREAM_HOST` ports
`3000`, `3001`, `4444`.

Ory/Docker server (two-server layout): allow `3000`, `3001`, `4444` **only from the Nginx server's
private IP**; nothing else needs to be open for Thermis (SSH aside).

Published Docker ports bypass `ufw` and `firewalld` INPUT rules, because the traffic is DNAT-ed and goes
through `FORWARD`. Put the restriction in Docker's `DOCKER-USER` chain (or in the cloud security
group / network firewall in front of the server):

```bash
NGINX_IP=10.x.x.x          # private IP of the Nginx server
EXT_IF=eth0                # interface that receives traffic from the network

for port in 3000 3001 4444; do
  sudo iptables -I DOCKER-USER -i "$EXT_IF" -p tcp \
       -m conntrack --ctorigdstport "$port" --ctdir ORIGINAL \
       ! -s "$NGINX_IP" -j DROP
done
```

Make the rules persistent (`iptables-persistent`, or a systemd unit that runs after `docker.service`),
and verify from a third machine (all must fail or time out):

```bash
nc -zv -w3 ORY_UPSTREAM_HOST 3000; nc -zv -w3 ORY_UPSTREAM_HOST 3001; nc -zv -w3 ORY_UPSTREAM_HOST 4444
nc -zv -w3 ORY_UPSTREAM_HOST 4000; nc -zv -w3 ORY_UPSTREAM_HOST 4001; nc -zv -w3 ORY_UPSTREAM_HOST 4445; nc -zv -w3 ORY_UPSTREAM_HOST 4446
```

Applications use `TRUST_PROXY=uniquelocal` (loopback + private ranges): this is correct when the Nginx
server has a private address. If it connects from a public address, the apps would ignore its forwarded
headers; fix it by setting `TRUST_PROXY` to that exact IP, never to `true`.

## 8. Environment configuration

Set the values from `staging.env.example` in `infra/docker/.env` on the Docker host. The only secrets to
create are the two Redis ones at the end of the table (once; keep them on later deployments).

| Variable | Value | Notes |
|---|---|---|
| `HYDRA_ISSUER` | `https://stg-thermis.astra.co.id` | Hydra `URLS_SELF_ISSUER`; no path, no trailing slash |
| `HYDRA_LOGIN_URL` | `https://stg-thermis.astra.co.id/auth/login` | |
| `HYDRA_CONSENT_URL` | `https://stg-thermis.astra.co.id/auth/consent` | |
| `HYDRA_LOGOUT_URL` | `https://stg-thermis.astra.co.id/auth/logout` | |
| `HYDRA_ERROR_URL` | `https://stg-thermis.astra.co.id/auth/error` | |
| `HYDRA_POST_LOGOUT_URL` | `https://stg-thermis.astra.co.id/auth/logged-out` | |
| `AUTH_APP_PUBLIC_URL` | `https://stg-thermis.astra.co.id/auth` | `PUBLIC_URL` of the auth container; source of the `/auth` prefix and of the Entra redirect URI |
| `PORTAL_ORIGIN` | `https://stg-thermis.astra.co.id` | origin only |
| `HYDRA_CORS_ORIGINS` | `https://stg-thermis.astra.co.id` | origin only, no path |
| `COOKIE_SECURE` | `true` | **new** in `docker-compose.yml` (was hard-coded `"false"`; default stays `false`) |
| `REDIS_PASSWORD` | `openssl rand -hex 32` | secret; required since Redis is part of the stack (it goes into the Redis URLs: hex only) |
| `CACHE_KEY_SECRET` | `openssl rand -base64 32` | secret; required, at least 16 characters; shared by the gateway and the api |

Public URLs (browser-facing) versus internal URLs: only the table above changes. Consequences worth knowing:

- Changing the issuer invalidates tokens issued under the old one, and every client application must use
  `https://stg-thermis.astra.co.id` as its issuer/authority.
- The API seed (run at every `api` start) re-registers the admin-portal OAuth client in Hydra with
  `https://stg-thermis.astra.co.id/api/auth/callback`, so no manual client edit is needed.
- Cookie names/paths are unchanged: `__Host-*` cookies require HTTPS, `Path=/`, no `Domain`; they are
  therefore host-scoped to `stg-thermis.astra.co.id`. Always use the hostname, never the server IP.

Apply:

```bash
cd infra/docker
docker compose config -q                       # validates interpolation
docker compose up -d --build --force-recreate redis hydra gateway api auth
```

## 9. Microsoft Entra ID registration

Register this **Web** redirect URI on the Entra app registration used by the Entra provider
(Authentication → Platform configuration → Web → Redirect URIs):

```text
https://stg-thermis.astra.co.id/auth/federation/callback/{provider-slug}
```

`{provider-slug}` is the slug of the provider in Thermis (Portal → Identity providers shows the exact
URI; the env example defaults are `astra-ad` and `astra-b2c`). Examples:

```text
https://stg-thermis.astra.co.id/auth/federation/callback/astra-ad
https://stg-thermis.astra.co.id/auth/federation/callback/astra-b2c
```

Azure AD B2C password reset: its return URI is
`https://stg-thermis.astra.co.id/auth/login/password-reset/return`.

Client IDs and secrets are unchanged. Entra requires an exact match, including scheme, host, path and
case.

## 10. Deployment steps

1. DNS: point `stg-thermis.astra.co.id` to the Nginx server.
2. Install the certificate (section 4) and Nginx (section 2).
3. On the Docker host: update `infra/docker/.env` (section 8), deploy this revision of the code
   (it contains the Backend Auth and Management API fixes), then `docker compose up -d --build`.
   Hydra is built on the server from `infra/hydra/source` (`infra/hydra/README.md`), not pulled from
   Docker Hub: `docker compose build hydra` before `up -d` (hydra-migrate and hydra-janitor use the
   same image). The first build takes about 5–6 minutes (compile about 3 minutes on 2 vCPUs) and
   needs about 2 GB of free RAM at its peak; later builds reuse the cache. Set `HYDRA_GO_IMAGE` and
   `HYDRA_BASE_IMAGE` to the Harbor mirrors of `golang:1.26.12-alpine3.25` and `alpine:3.22`.
   Redis (the gateways' shared token cache and the shared rate limits) is part of the stack: set
   `REDIS_PASSWORD` (hex) and `CACHE_KEY_SECRET` in `.env` first, or `docker compose` refuses to start.
   It is built from `infra/redis/source` (`infra/redis/README.md`) by `docker compose build redis`;
   set `REDIS_BASE_IMAGE` to the Harbor mirror of `alpine:3.22`.
   Before deploying, check which applications still have local accounts assigned (the seed detaches them from
   every application except the portal). Replace `thermis-admin-portal` if `ADMIN_PORTAL_CLIENT_ID` differs;
   any row returned is an application that will lose its local sign-in:

   ```sql
   SELECT a.name, oc."hydraClientId"
   FROM "ApplicationIdentityProvider" aip
   JOIN "IdentityProvider" ip ON ip.id = aip."providerId" AND ip.type = 'LOCAL'
   JOIN "Application" a ON a.id = aip."applicationId"
   LEFT JOIN "OAuthClient" oc ON oc."applicationId" = a.id
   WHERE oc."hydraClientId" IS DISTINCT FROM 'thermis-admin-portal';
   ```

   **Database already in use, migrations applied by hand (DBA rule):** set `THERMIS_AUTO_MIGRATE=false` in
   `infra/docker/.env`. The default is `true`, and `prisma migrate deploy` against a database that was not set up
   by Prisma fails, which stops `api-migrate` and with it the api. Keep `THERMIS_AUTO_SEED` at `true` (or unset):
   the seed is what detaches `LOCAL` from the other applications. Take a `pg_dump` of `thermis` first: those
   detached assignments can only be restored from a backup.

   **Rollout of local-account MFA in one deployment (recommended):** the manual DDL only adds nullable columns and
   a new table, all with `IF NOT EXISTS`, so the version that is running today keeps working once it is applied.
   1. Run the query above and note which applications lose local sign-in.
   2. The DBA runs `apps/backend-api/prisma/manual/20261222_local_account_totp.sql` on the `thermis` database
      while the current version is still running. If the environment is behind on earlier manual DDL
      (`prisma/manual/*.sql`), run those first, in file-name order; they are idempotent too (follow each file's
      header, e.g. `CREATE INDEX CONCURRENTLY` in `20261211_*`).
   3. Deploy this revision (both parts at once). If the code arrives as a zip rather than a `git` checkout,
      build it with `git -c core.autocrlf=false archive --format=zip --prefix=thermis/ -o thermis.zip <commit>`
      so that every file keeps the bytes stored in the repository (a Windows checkout would otherwise put CRLF
      into the archive). Unzip it into a new folder, keep the old folder for a rollback, and copy the existing
      `infra/docker/.env` across (the archive has none). The compose project name is fixed (`name: thermis`), so
      the new folder replaces the running containers.
   4. Step 5 of the two-part order below (enrol the bootstrap administrator).

   Rollback: `docker compose up -d --build` from the old folder. The DDL can stay; the old version ignores it.

   **Rollout order for local-account MFA in two parts** (when the DDL cannot be applied before the deployment;
   deployed one after the other):
   1. Run the query above and note which applications lose local sign-in.
   2. Deploy part 1 (local accounts only for the portal; the seed detaches `LOCAL` elsewhere): the commits up to
      and including "Portal: pilihan akun lokal hanya di aplikasi portal; dokumentasi".
   3. The DBA runs the manual DDL `apps/backend-api/prisma/manual/20261222_local_account_totp.sql` on the
      `thermis` database (then `prisma migrate resolve --applied 20261222090000_local_account_totp` if
      `_prisma_migrations` is tracked).
   4. Deploy part 2 (`LOCAL_ACCOUNT_MFA` defaults to `required`; set `off` only as an emergency switch).
      **Not before step 3:** the API of part 2 reads the new columns (Prisma selects `totpEnabledAt`), so
      without the DDL every local sign-in and the Local accounts list in the portal fail.
      **Do not roll back the login app on its own** after part 2: an older login app ignores the `mfa` answer
      and accepts local accounts with the password only. Roll back the API and the login app together (or set
      `LOCAL_ACCOUNT_MFA=off` deliberately).
   5. The bootstrap administrator signs in, enrols an authenticator and stores the recovery codes in the
      team password vault.

   If an administrator is locked out of TOTP and no other administrator can use Reset MFA in the portal:

   ```bash
   docker compose exec api node dist/scripts/reset-local-mfa.js admin@example.com
   ```

   The next sign-in of that account goes through enrolment again.

4. Firewall (section 7).
5. On the Nginx server: render and enable the config (section 3).
6. Register the Entra redirect URI(s) (section 9).
7. Run the validation (section 11).

## 11. Validation commands

From the Nginx server (direct to the upstreams):

```bash
curl -I  http://ORY_UPSTREAM_HOST:3000
curl -i  http://ORY_UPSTREAM_HOST:3001/health/live
curl -i  http://ORY_UPSTREAM_HOST:4444/.well-known/openid-configuration
```

Public:

```bash
curl -I  https://stg-thermis.astra.co.id/
curl -i  https://stg-thermis.astra.co.id/auth/login          # 400 "Invalid request" page is expected without a challenge
curl -i  https://stg-thermis.astra.co.id/auth/static/styles.css   # 200 text/css
curl -i  https://stg-thermis.astra.co.id/.well-known/openid-configuration
curl -s  https://stg-thermis.astra.co.id/.well-known/openid-configuration | python3 -m json.tool
curl -s  https://stg-thermis.astra.co.id/api/PasswordHistory      # "Ok" from Backend Auth (Duende path), not a 404
curl -si https://stg-thermis.astra.co.id/saml/metadata | head -1  # 200 with the SAML bridge, else the gateway's JSON 404
curl -sI https://stg-thermis.astra.co.id/.well-known/openid-configuration | grep -i x-request-id   # 32 hex = Nginx $request_id
sudo tail -n 5 /var/log/nginx/stg-thermis.access.log              # rid=... rt=... urt=...
```

Expected discovery values:

```json
{
  "issuer": "https://stg-thermis.astra.co.id",
  "authorization_endpoint": "https://stg-thermis.astra.co.id/connect/authorize",
  "token_endpoint": "https://stg-thermis.astra.co.id/connect/token",
  "userinfo_endpoint": "https://stg-thermis.astra.co.id/connect/userinfo",
  "jwks_uri": "https://stg-thermis.astra.co.id/.well-known/openid-configuration/jwks"
}
```

Automated subset (also checks the Duende paths, `/saml/`, `X-Request-Id`, that admin/health/version are not
reachable and, without `CURL_OPTS`, the certificate):

```bash
./smoke-test-staging.sh
```

Manual end-to-end (cannot be automated without Entra credentials): open the Portal, sign in through
Entra ID, and confirm in the browser's network tab the sequence

```text
/api/auth/login -> /oauth2/auth -> /auth/login -> /auth/login/federate
 -> login.microsoftonline.com -> /auth/federation/callback/{slug} -> /oauth2/auth
 -> /auth/consent (if required) -> /api/auth/callback -> portal
```

with no redirect to `localhost`, a Docker hostname or an IP address. Then check consent, sign-out
(`/auth/logout` → `/auth/logged-out`), a token exchange against `/connect/token`, and that the `iss`
claim of the ID token is exactly `https://stg-thermis.astra.co.id`.

## 12. Troubleshooting

**502 Bad Gateway**
`sudo tail -f /var/log/nginx/error.log`.
- `connect() failed (111: Connection refused)`: the container is not up or `ORY_UPSTREAM_HOST` is wrong (`docker compose ps`; `curl` the upstream from the Nginx server).
- `(110: Connection timed out)`: the firewall *drops* the Nginx server (section 7); check the allowed IP.
- `(13: Permission denied)`: SELinux, see section 2.
- `upstream sent too big header`: keep the buffer directives of the template.

**404**
- The Portal's own 404 for `/auth/...`, `/connect/...` or `/oauth2/...`: the location is not matched; confirm the file is enabled and Nginx reloaded (`nginx -T | grep stg-thermis`).
- Express "Page not found" for `/auth/...`: a `proxy_pass` without the trailing `/` would forward `/auth/login` instead of `/login`.
- 404 for `/auth/static/styles.css` in the browser: `AUTH_APP_PUBLIC_URL` has no `/auth`, so the page links `/static/styles.css` (served by the Portal); fix the env and recreate `auth`.
- `/health/...`, `/version` and `/admin/...` are 404 on purpose (not routed to Hydra).
- `/api/PasswordHistory` or `/Account/ChangePassword` answer the Portal's (or the Management API's) 404:
  the Duende regex location is missing, or `location /api/` was given `^~` (section 3).
- `/saml/...` answers the Portal's HTML 404: the `/saml/` location is missing. The gateway's own 404 is JSON
  `{"error":"not_found"}` and means `GATEWAY_SAML_BRIDGE_URL` is not set.

**Timeout (504)**
Slow upstream, usually Entra over the outbound proxy during `/auth/federation/callback/...` (`OUTBOUND_PROXY_URL` in `.env`, `docker compose logs auth`). Raise `proxy_read_timeout` only after confirming the upstream is merely slow.

**Redirect mismatch**
- `AADSTS50011` (Entra): the redirect URI is not registered exactly (section 9). The app sends `{AUTH_APP_PUBLIC_URL}/federation/callback/{slug}`; compare `docker compose exec auth printenv PUBLIC_URL`.
- Hydra `The 'redirect_uri' parameter does not match ...`: the registered client lacks that URI (admin-portal client: restart `api` to re-seed it with `PORTAL_ORIGIN`).
- Browser lands on `localhost`/an IP: a variable of section 8 still has an old value (`docker compose exec hydra printenv | grep URLS_`).
- "Sign-in expired" after returning from Entra: the transaction cookie was set for another host; always start from `https://stg-thermis.astra.co.id`.
- "Request rejected" on a form: the CSRF cookie (`__Host-thermis_csrf`) was not sent; usually the page was opened over HTTP or via an IP.

**Issuer mismatch**
- Clients report an `iss` mismatch: the client's authority must be exactly `https://stg-thermis.astra.co.id` (no path, no trailing slash, no `:4444`).
- Discovery shows the old issuer: `docker compose exec hydra printenv URLS_SELF_ISSUER`, then recreate `hydra` (and `gateway`, which reads Hydra's discovery; its document is cached for 60 s).
- Old clients still using `https://stg-thermis.astra.co.id/oidc`: that path no longer exists (404); switch them to the root issuer.

### Duende compatibility notes (OIDC gateway)

- **`state`:** Duende accepts an authorize request without `state` (optional in RFC 6749); Hydra answers
  `invalid_state` for a `state` shorter than 8 characters and has no setting for it. The gateway pads a
  missing or short `state` before calling Hydra and removes the padding in the redirect back to the
  client, so the client receives exactly the `state` it sent (or none). A `state` of 8+ characters is never
  touched. Set `STATE_PADDING=false` on the gateway container to get Hydra's strict behaviour back.
  Limits: `response_mode=form_post` is not rewritten, and a clientless request without `state` has no CSRF
  protection on the client side (the same as with Duende).
- **`nonce`:** Hydra rejects a `nonce` shorter than 8 characters. It cannot be padded, because the client
  compares it with the signed `nonce` claim of the ID token.

## 13. Known risks and limits

- `hydra` runs **without** `--dev` (the `docker-compose.yml` default since December 2026; `staging.env.example` also sets `HYDRA_SERVE_FLAGS=` so an old `.env` cannot keep it). With `--dev` Hydra set its login/consent CSRF cookies without the `Secure` flag even over HTTPS (`ory_hydra_login_csrf_dev_*`). Check after deploying: `docker compose exec hydra ps` / the container command must not contain `--dev`, and the CSRF cookie set on `/oauth2/auth` must carry `Secure`.
- The `api` container runs with `NODE_ENV: production` (December 2026; before, `test`). The plain-HTTP back-channel to `http://hydra:4446` is allowed because `HYDRA_PUBLIC_URL` is http, not because of `NODE_ENV`, and `PORTAL_ORIGIN` must be https (http only for localhost).
- Any other proxy/load balancer placed in front of this Nginx needs the `realip` handling mentioned in section 3.
- The firewall commands are a template; verify them on the server (section 7) because Docker/firewall versions differ.
