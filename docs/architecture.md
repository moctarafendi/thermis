# Thermis architecture

Thermis is an identity management platform built **on** Ory Hydra. It does not implement OAuth 2.0 or OpenID Connect itself. Hydra issues every token, and Thermis manages, federates, and audits around it.

## Components

```mermaid
flowchart LR
  subgraph Browser
    A[Administrator]
    U[End user]
  end

  subgraph Public["Public entry points (TLS via Nginx)"]
    P["Identity Management Portal<br/>Next.js :3000"]
    L["Login & Consent app<br/>Express :3001"]
    GW["OIDC gateway<br/>:4444"]
    HP["Ory Hydra public<br/>:4446"]
  end

  subgraph Private["Private network only"]
    API["Management API<br/>Express :4000"]
    INT["Management API internal listener<br/>:4001"]
    HA["Ory Hydra admin<br/>:4445"]
    DB[("PostgreSQL<br/>thermis + hydra DBs")]
  end

  subgraph Upstream["External identity providers"]
    E[Microsoft Entra ID]
    B[Azure AD B2C]
    X[Entra External ID]
    G[Generic OIDC]
  end

  A -->|HTTPS| P
  P -->|"/api proxy (same origin)"| API
  API -->|Admin SDK| HA
  API -->|discovery, JWKS| HP
  API --> DB
  API -->|"SSRF-guarded discovery + tests"| Upstream

  U -->|"authorize / token (/connect/*)"| GW
  GW -->|"path rewrite + proxy"| HP
  GW -.->|"/connect/introspect"| HA
  HP -->|login_challenge / consent_challenge| L
  L -->|accept / reject challenges| HA
  L -->|"provider config, identities, events"| INT
  L -->|"OIDC code flow (SSRF-guarded)"| Upstream
  HA -.->|token hook| INT
  INT --> DB
  HA --> DB
```

| Component | Responsibility | Exposure |
|---|---|---|
| **Portal** (`apps/frontend-portal`) | Admin UI. Proxies `/api/*` to the management API so the session cookie stays first-party; no tokens reach the browser. | Public |
| **Management API** (`apps/backend-api`, :4000) | Orchestrates all admin operations: RBAC, validation, Hydra Admin API via a single adapter, PostgreSQL, audit, configuration history, reconciliation. | Private; only the portal calls it |
| **Internal listener** (`apps/backend-api`, :4001) | Login-app support (login context, provider runtime config, identity resolution, local-account verification, auth events) and Hydra's **token hook**. Bearer service token / hook key. | Private; login app + Hydra only |
| **Login & Consent app** (`apps/backend-auth`) | Implements Hydra's login, consent and logout challenge flows, provider selection, upstream OIDC federation, local login. | Public |
| **OIDC gateway** (`tools/oidc-gateway`, :4444) | Reverse proxy in front of Hydra's public port. Serves the `/connect/*` endpoint paths, rewrites the discovery document and implements `/connect/introspect`. No dependencies. | Public (this is the issuer URL) |
| **SAML bridge** (`tools/saml-bridge`, :4600, optional) | SAML 2.0 IdP for SAML applications registered in the portal (e.g. UL360). Signs in as each application's OAuth client (code + PKCE, `private_key_jwt`) and turns the result into a signed SAML Response. samlify + libxml2-wasm. | Public under `/saml` on the issuer host (the gateway forwards it; Nginx routes `/saml/` to the gateway) |
| **Ory Hydra v26.2** | OAuth 2.0 / OIDC authorization server: clients, tokens, signing keys, sessions. Built from the tag source plus vendored Go modules in `infra/hydra/source` (`infra/hydra/README.md`), unmodified; not pulled from Docker Hub. | Public port (:4446) reachable only by the gateway; admin port private |
| **PostgreSQL** | `thermis` (Prisma) and `hydra` (Hydra migrations) databases. | Private |
| **Ory Kratos** | Optional local-identity backend, not deployed in Phase 1–4; see roadmap. Bootstrap/break-glass local accounts use the built-in store. | — |
| **Ory Polis** | Evaluated for SAML→OIDC federation (an external SAML IdP signing users *into* Thermis); it would plug in as a Generic OIDC provider. The opposite direction (Thermis as SAML IdP) is the SAML bridge. | — |

## Capability classification

Every feature was classified before implementation, so nothing assumes a Duende feature exists in Hydra.

| Feature | Hydra-native | Management API | Login/consent app | External IdP | Infra |
|---|:-:|:-:|:-:|:-:|:-:|
| Client CRUD, redirect URIs, CORS origins, scopes, audiences, grant types | ● | orchestrates, validates | | | |
| Client authentication (`client_secret_basic/post`, `private_key_jwt`, `none`) | ● | profile rules | | | |
| Per-client access/ID/refresh token lifespans | ● (`setOAuth2ClientLifespans`) | token policies | | | |
| Opaque vs JWT access tokens per client | ● (`access_token_strategy`) | | | | |
| Skip consent for first-party apps | ● (`skip_consent`) | | | | |
| PKCE for public clients | ● global (`pkce.enforced_for_public_clients`) | | | | |
| PKCE for selected confidential clients | ✗ (global only) | flag | ● inspects `request_url` | | |
| Refresh token rotation | ● always on; grace period is global | documented | | | |
| Client secret rotation | ● single secret, immediate replacement | ● one-time display | | | |
| Enable / disable application | ✗ no flag | status | ● rejects login | | |
| …block all grants for a disabled app | ● token hook (HTTP 403) | ● hook endpoint | | | |
| Custom token claims | ● consent session + token hook | claim definitions | ● sets at consent | | |
| Application permissions (`permissions` claim) | ● token hook | ● catalog & assignment | | | |
| Identity provider registry, discovery, tests | | ● | | metadata | |
| Federation (Entra ID / B2C / External ID / OIDC) | | provider config | ● openid-client RP | ● | |
| Token introspection | ● admin API | RBAC + audit | | | |
| Revoke client tokens / consent / login sessions | ● | RBAC + audit | | | |
| JWKS visibility, signing key rotation | ● (`createJsonWebKeySet`) | strips private params | | | |
| Token issuance statistics | | ● hook counters | | | |
| RBAC, audit, configuration history | | ● | | | |
| Secret encryption at rest | | ● AES-256-GCM vault | | | KMS / Key Vault for the key ring |
| Network isolation of admin endpoints | | | | | ● unpublished ports + host firewall (docker-compose, Nginx) |

## OIDC gateway (`/connect/*` endpoints)

Hydra's endpoint paths are compiled into its binary and cannot be configured. To keep existing clients working unchanged (the Duende-style layout), `tools/oidc-gateway` sits on the issuer URL and rewrites paths before proxying to Hydra's public port:

| Client path | Hydra path |
|---|---|
| `/connect/authorize` | `/oauth2/auth` |
| `/connect/token` | `/oauth2/token` |
| `/connect/userinfo` | `/userinfo` |
| `/.well-known/openid-configuration/jwks` | `/.well-known/jwks.json` |
| `/connect/endsession` | `/oauth2/sessions/logout` |
| `/connect/revocation` | `/oauth2/revoke` |
| `/connect/introspect` | handled by the gateway (Hydra's admin `introspect`) |

- `/.well-known/openid-configuration` is rewritten, so discovery-based clients pick up the new paths. Native Hydra paths keep working.
- `/connect/introspect` follows RFC 7662: `POST`, `application/x-www-form-urlencoded` with `token`. The caller (the resource server) authenticates in one of two ways:
  - `Authorization: Bearer <access token>` issued by this Hydra, which must be active;
  - `Authorization: Basic base64(client_id:client_secret)`, as resource servers call Duende, with an M2M client registered in Thermis (grant `client_credentials`, token endpoint auth `client_secret_basic`). Hydra cannot check a client secret without issuing a token, so the gateway forwards the header unchanged to Hydra's token endpoint as a `client_credentials` request (with `scope=INTROSPECT_REQUIRED_SCOPE` when set): a token issued means a valid caller; 400/401/403 from Hydra (wrong secret, grant or scope not allowed; the token hook answers 403 for a disabled application), or `access_denied` whatever the status, answers `401 invalid_client`, and the gateway logs Hydra's OAuth error code (`reason`); any other answer (5xx, 404, 408, 429, timeout) answers `502`. `INTROSPECT_BASIC_AUTH=false` turns this off; discovery lists `client_secret_basic` only while it is on.

  A valid caller (either way) is remembered for `INTROSPECT_CALLER_CACHE_SECONDS` (30), never past its token's expiry; a rotated secret or a disabled application is still accepted until then. A rejected caller is never remembered, and concurrent requests with the same credentials share one check. Secrets and the `Authorization` header are never logged (cache keys are hashes). Set `INTROSPECT_REQUIRED_SCOPE` to require a scope from every caller. Unknown or expired tokens return `{"active": false}`. Unlike Duende, the answer is not limited to tokens meant for the caller's API resource: any authenticated caller may introspect any token, so keep the required scope for resource servers only. Each check is a real `client_credentials` token request, so it runs the token hook and counts in the portal's token metrics ("Tokens issued", and "denied" for a disabled application, which is never cached): about two per minute per resource server per gateway process (`GATEWAY_WORKERS` × replicas) with the default 30-second cache. Those tokens are never used and expire on their own.
- The Hydra admin API is never proxied (`/admin/*` returns 404). The gateway reaches the admin API only for introspection, over the private network.
- Hydra still builds some redirects itself (for example the post-login redirect back to `/oauth2/auth?login_verifier=…`); those keep using the native path and work through the gateway.
- **CORS on the token endpoint is per client.** A token request (`/connect/token` or `/oauth2/token`) that carries an `Origin` is forwarded only if that origin is in the `allowed_cors_origins` of the client the request names (Basic-auth username or `client_id` form field, looked up via `GET /admin/clients/{id}` and cached per client for `CORS_CACHE_SECONDS`). Unidentifiable, unknown or unlisted → rejected before reaching Hydra (400/403); admin lookup failure → 503 (fail closed, no stale fallback). The `OPTIONS` preflight cannot name a client, so it only checks that *some* client registered the origin and grants no token. Requests without an `Origin` are unaffected. Client authentication still happens in Hydra. Wildcard origins are not interpreted by the gateway.
- **UserInfo shape (opt-in).** Hydra's `/userinfo` adds `aud`, `iat`, `iss` and `rat`. Set the gateway env `USERINFO_OMIT_CLAIMS=aud,iat,iss,rat` to drop them from the JSON response (Duende parity); `sub` is never removed, signed (JWT) and error responses are untouched. Default: unchanged.
- **Caching.** Discovery is cached for `DISCOVERY_CACHE_SECONDS` (60), the JWKS for `JWKS_CACHE_SECONDS` (30) and an active introspection caller for `INTROSPECT_CALLER_CACHE_SECONDS` (30); a stale discovery/JWKS copy is served while Hydra is unreachable, errors are never cached, `0` disables a cache. After a signing-key rotation the new key is published through the gateway at most `JWKS_CACHE_SECONDS` later, so keep it short.
- **Token cache (introspection and userinfo).** `TOKEN_CACHE` = `off` | `memory` (default) | `store`.
  The answer for the *introspected* token (only `active: true`) and a successful `GET /connect/userinfo`
  (Bearer header) are cached, never past the token's `exp` (a userinfo document takes the `exp`,
  subject and client of the token's introspection); a `scope` request is answered from the cache only
  when the token was granted that scope. Keys are an HMAC of the token: neither memory nor the store
  holds a token. Concurrent lookups of one token share one call to Redis or Hydra (single flight).
  - `memory`: per process, `TOKEN_CACHE_SECONDS` (5).
  - `store`: one cache for all gateway instances through **Redis** (8.2 in docker-compose, built
    from the official release source in `infra/redis/source`; any Redis-protocol server works; `EVAL` must be allowed): `CACHE_STORE_URL=redis[s]://:<password>@host:6379/0`,
    `CACHE_KEY_SECRET` (the same on every instance and on the api), entries for
    `CACHE_STORE_TTL_SECONDS` (300, at most 3600) behind a 1-second memory layer. Redis runs with
    `maxmemory-policy volatile-ttl` (cache entries are evicted before revocation markers).
  - **Revocation.** `POST /connect/revocation` through the gateway deletes the token's entries (memory
    and store) before and after Hydra revokes it. When the portal revokes a subject's sessions, all of a
    client's tokens, or disables/deletes an application, the api writes a *revocation marker*
    (`thermis:tc:v1:rv:s|c:<HMAC>` = time + 5 s clock margin, kept 24 h; api env
    `TOKEN_CACHE_STORE_URL` / `TOKEN_CACHE_KEY_SECRET` = the gateway's values). Each store entry records
    when it was fetched from Hydra and an HMAC of its subject and client; the lookup (one Lua script, one
    round trip) ignores entries fetched before a marker. Revocations therefore apply within the
    1-second memory layer, not the store TTL. Not covered: tokens revoked directly in Hydra's admin
    API, and an active *introspection caller* (`INTROSPECT_CALLER_CACHE_SECONDS`, memory). In
    `memory` mode a token revoked elsewhere can be answered `active` for up to `TOKEN_CACHE_SECONDS`;
    use `off` when revocation must take effect immediately everywhere.
  - **Failures.** A failing store never fails a request: the lookup goes to Hydra. A store call times
    out after `CACHE_STORE_TIMEOUT_MS` (100), checked after the pending replies were read, so a busy
    event loop is not mistaken for a slow Redis; a timed-out command does not drop the connection, and
    opening a connection counts against the same timeout. The circuit breaker skips the store when
    `CACHE_BREAKER_FAILURE_RATIO` (0.5) of the last `CACHE_BREAKER_MIN_CALLS` (20) calls, all within
    `CACHE_BREAKER_WINDOW_SECONDS` (10), failed, or at once when a connection cannot be opened; one
    dropped connection counts once. While skipped, revocation markers cannot be read; after 5, 10, then
    30 s a single `PING` decides.
  - **Fallback.** Memory keeps each answer up to `TOKEN_CACHE_SECONDS` after the store (or Hydra) last
    confirmed it, but serves it on its own only during the first second. When the store cannot answer
    (a failed call, or the breaker skipping it), an answer confirmed within its fallback age is served
    instead of asking Hydra; the age is jittered per entry between half and all of
    `TOKEN_CACHE_SECONDS`. Without it, an outage sent every active token to Hydra within one second, and
    the replacements expired together again 5 s later (2 vCPU saturated, p95 up to seconds in the load
    test). A store answer of "gone" or "revoked" removes the memory copy, so it is never a fallback. The
    age counts from when the answer arrived (a slow Hydra must not hand out half-expired fallbacks); the
    store entry keeps the time Hydra was asked, for the revocation markers. While the store cannot
    answer, a revoked token is accepted at most `TOKEN_CACHE_SECONDS` after its last confirmation arrived,
    including a revocation in the second before the outage. Metrics:
    `gateway_cache_store_breaker_state`, `gateway_cache_store_duration_seconds`,
    `gateway_cache_store_timeouts_total`, `gateway_singleflight_coalesced_total`,
    `gateway_token_cache_lookups_total{result="fallback"}` (alerts in
    `infra/observability/prometheus/alerts.yml`). Load test behind these choices:
    `scripts/loadtest/README.md`.
  - `TOKEN_CACHE_USERINFO=false` keeps userinfo (personal data) out of the cache.
  Unset `TOKEN_CACHE` = `store` when `CACHE_STORE_URL` is set, `memory` otherwise. docker-compose:
  Redis is part of the stack and `store` is the default (`REDIS_PASSWORD`, `CACHE_KEY_SECRET`;
  `GATEWAY_TOKEN_CACHE*`, `GATEWAY_CACHE_*`).
- **Processes.** One Node process saturates one CPU core; in load tests the gateway reached that limit before Hydra. `GATEWAY_WORKERS=N` (or `auto` = one per CPU) starts N worker processes sharing the port (round-robin); caches are per worker. In production prefer more gateway containers with one worker each.
- **Upstream concurrency.** `UPSTREAM_MAX_INFLIGHT` (default 0 = unlimited) caps the requests each worker has open to Hydra (proxied requests and admin introspection); others wait up to `UPSTREAM_QUEUE_TIMEOUT_MS` (5000) and then get `503 temporarily_unavailable` with `Retry-After: 1`. Hydra holds a database connection per request, sometimes two; when more requests reach it than its pool has connections, every connection ends up *idle in transaction* and all requests time out (load test: 16–20% errors at ~30 logins/s with the default pool). Keep `UPSTREAM_MAX_INFLIGHT × workers × gateway replicas` well below Hydra's pool, leaving room for admin calls that do not pass the gateway (login app, API).
- **Hydra database pool.** Always set `max_conns`/`max_idle_conns` in Hydra's DSN (`…?sslmode=…&max_conns=40&max_idle_conns=20`; docker-compose: `HYDRA_DB_MAX_CONNS`). Hydra's default is 2 × CPUs, only 4 on a 2-CPU server. Budget: Hydra `max_conns` × replicas + API `DATABASE_POOL_MAX` × replicas + others < Postgres `max_connections` (PgBouncer for many replicas). In shell-sourced env files quote the DSN: an unquoted `&` ends the assignment.
- **`/saml/*` → SAML bridge.** With `SAML_BRIDGE_URL` set, the gateway streams `/saml` and `/saml/…` (decoded path, so `%73aml` counts) to the bridge unchanged — query byte for byte (the HTTP-Redirect binding signs the raw query), body, `Set-Cookie` — outside the Hydra concurrency limiter. Unset: `/saml/*` answers 404 and never reaches Hydra.
- Tests: `yarn workspace @thermis/oidc-gateway test`.

## SAML bridge (`tools/saml-bridge`, optional)

SAML-only applications sign in through Thermis like any OIDC application; the bridge translates. Details,
configuration and security notes: `tools/saml-bridge/README.md`.

```
SP ─AuthnRequest─► <issuer>/saml/sso ─► bridge ─► <issuer>/connect/authorize ─► Hydra ⇄ login app (Entra, local, MFA)
SP ◄─signed SAML Response (auto-POST, RelayState)─ bridge ◄─ <issuer>/saml/oidc-callback (code)
```

- **Own container**, not part of the gateway or the login app: SAML/XML parsing of foreign messages is
  kept out of the token path, it has dependencies (samlify, libxml2-wasm) the gateway does not, and it
  can be switched off. docker-compose: profile `saml` + `GATEWAY_SAML_BRIDGE_URL`
  (`infra/docker/saml/README.md`); Nginx routes `/saml/` on the issuer host to the gateway.
- **One public address**: entityID `<issuer>/saml/metadata`, SSO `<issuer>/saml/sso`. Fix the issuer URL
  before registering with an SP; changing it means every SP re-imports the metadata.
- **SAML applications are applications** (type `SAML`, managed in the portal): SP metadata, NameID
  format, attribute map and signature rules (table `SamlServiceProvider`), plus the usual identity
  providers, audit and history. The API parses the metadata (`domain/applications/saml.ts`), keeps one
  application per entityID, and gives each SAML application its own Hydra client configured by
  Thermis: `private_key_jwt` with the bridge's JWKS (`SAML_BRIDGE_JWKS_URI`), redirect
  `<issuer>/saml/oidc-callback`, code + PKCE, no consent screen, no refresh tokens. No secret exists.
- **The bridge reads them** from `GET /internal/v1/saml/service-providers` (service token; active
  applications only), every `SP_REFRESH_SECONDS` and at once for an unknown entityID. Server-to-server
  OIDC calls use `OIDC_INTERNAL_URL` (the gateway service), the browser the public endpoints.
- **Failures after a valid AuthnRequest** (cancelled, passive without session, token error, missing
  NameID value) go back to the SP as a signed SAML Response with status `Responder`, `StatusMessage`
  `Id:<correlation id> ; Message: THERMIS-SAML-00x: …` and `StatusDetail/IsPolicySpecificError` (the
  Azure AD B2C format); untrusted requests get an error page.
- **Stateless**: the sign-in in progress is an encrypted, browser-bound cookie; any number of instances.

## Key flows

### End-user sign-in via an upstream IdP

```mermaid
sequenceDiagram
  autonumber
  participant App as Registered application
  participant H as Hydra (public)
  participant L as Login app
  participant I as Mgmt API (internal)
  participant HA as Hydra (admin)
  participant IdP as Upstream IdP
  App->>H: /oauth2/auth (code + PKCE)
  H->>L: /login?login_challenge
  L->>HA: getOAuth2LoginRequest
  L->>I: login-context(client_id) → app status, PKCE policy, providers
  L-->>App: (disabled / unregistered / PKCE missing → reject + Access denied page)
  L->>IdP: authorize (state, nonce, PKCE) — tx in encrypted cookie
  IdP->>L: /federation/callback/{slug}?code&state
  L->>IdP: token exchange (SSRF-guarded fetch)
  Note over L: openid-client validates state, iss, signature (JWKS),<br/>aud, azp, exp, nonce; Entra tenant allow-list
  L->>I: resolve identity (provider, tid:oid | sub) → stable subject
  L->>HA: acceptOAuth2LoginRequest(subject, context: mapped profile)
  H->>L: /consent?consent_challenge
  L->>HA: acceptOAuth2ConsentRequest(scopes, session claims)
  H->>App: authorization code
  App->>H: /oauth2/token
  H->>I: token hook (deny if disabled, add permissions, count)
  H-->>App: Hydra-issued tokens (upstream tokens are discarded)
```

### E-mail first and unknown e-mail domains

When a provider of the application owns an e-mail domain, the login page asks for the e-mail first
(`domain/home-realm.ts`, `decideHomeRealm`). A registered domain goes to its provider. An unregistered
domain goes to the application's **unknown-domain provider** when one is set (portal: *Unknown e-mail
domains go to*; column `ApplicationIdentityProvider.isUnknownDomainFallback`, at most one per
application, never the local provider). For example, UL360 sends vendors with their own company
domains to Azure AD B2C. "Continue" federates there with `login_hint`, and "Forgot password?" opens
that provider's password reset page. Without the setting, unregistered domains go to the local
password step, or are refused when the application has no local accounts (as before). With the
setting, local accounts sign in through a separate *Sign in with a local account* link
(`/login?login_challenge=…&local=1`), so the page never reveals whether an address is a local
account. The same domain rule (`sessionDomainAllowed`) is applied to SSO sessions and federation
callbacks of providers that own domains. A session from an unregistered domain obtained through one
application does not open another application without that setting. Hydra first asks the user to
sign in again (`session_domain_not_allowed_reauth`), then refuses (`session_domain_not_allowed`).
A callback is refused with `email_domain_not_allowed`. Identities without an e-mail are let through
and logged.

### Local accounts are for the admin portal only

Local accounts (the built-in `LOCAL` provider) sign in to the admin portal and nowhere else; they are the
bootstrap and break-glass accounts. The portal application is the one whose Hydra client ID equals
`ADMIN_PORTAL_CLIENT_ID` (default `thermis-admin-portal`). Three layers enforce this:

- **Save rule** (`resolveReferences`): assigning `LOCAL` to any other application is refused with 422
  (see `docs/api.md`). The portal hides the option there (`ApplicationDetail.isAdminPortal`).
- **Login context guard** (`LoginPageService.loadLoginContext`): `LOCAL` is dropped from the providers of
  every client except the portal. So the local form, the *Sign in with a local account* link and local SSO
  sessions are closed on other applications even if the data is wrong (an unregistered domain becomes
  `invalidDomain`, or goes to the unknown-domain provider; a local SSO session triggers the usual one-time re-login).
- **Seed** (`scripts/detach-local-provider.ts`): detaches `LOCAL` from every non-portal application, idempotent,
  logging each affected application and warning when it is left with no provider. With `THERMIS_AUTO_SEED=false`
  the guard still holds; the portal refuses to save such an application until `LOCAL` is removed manually.

#### Two-step verification (TOTP) for local accounts

Because local accounts reach the admin portal, a password alone is not enough. With `LOCAL_ACCOUNT_MFA=required`
(the default) every local sign-in ends in a TOTP step (RFC 6238: HMAC-SHA1, 6 digits, 30 s, ±1 step):

1. `POST /login/local` checks the password through `/internal/v1/local/verify`, which answers `mfa: enroll` (no
   confirmed authenticator yet) or `mfa: verify`. The login app stores the pending state in the encrypted and
   authenticated cookie `thermis_mfa` (JWE `dir`/`A256GCM`; named `__Host-thermis_mfa` under HTTPS; 5 minutes,
   bound to the login challenge) and redirects to `/login/mfa`. Hydra is not told anything yet.
2. **Enrol:** QR code and the secret in groups of four, then a code to confirm. Confirmation revokes the account's
   Hydra login sessions, then activates TOTP and shows 10 one-time recovery codes once. A second confirmation (a
   double submit, or enrolment finished in another tab) answers `already_enabled`: the login app moves on to the
   code step with a hint to ask an administrator for a reset if the recovery codes were not saved. **Verify:** a 6-digit code, or
   `Use a recovery code`. A used TOTP step cannot be replayed.
3. Only after that does the login app accept the login in Hydra, with `amr = ["pwd", "otp"]`.
4. Wrong codes count towards the same lockout as wrong passwords; a correct password alone no longer clears the
   counter (otherwise an attacker could reset the count by alternating). Every password and code reserves its
   attempt atomically in the database before it is checked (one `UPDATE … RETURNING`), so parallel guesses
   cannot get past `LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS`. The code is checked in the API
   (`application/login-support/local-mfa.service.ts`); secrets are encrypted with the vault, recovery codes stored
   as SHA-256 hashes.
5. An SSO session of a local account that has not enrolled is not honoured: the login app forces one sign-in again.

Recovery: an administrator with `identity-providers:write` uses **Reset MFA** in Administrators -> Local accounts
(`POST /administrators/local-accounts/{id}/reset-mfa`). If no administrator can sign in, run
`docker compose exec api node dist/scripts/reset-local-mfa.js <email>` on the host.

`LOCAL_ACCOUNT_MFA=off` is an emergency switch: TOTP is skipped for everyone and `local/verify` answers `mfa: none`.
Switching back to `required` does not revoke sessions created while it was `off`; they end after
`REMEMBER_LOGIN_SECONDS`, or revoke them from the portal's Security page.

This supersedes part of `docs/superpowers/specs/2026-12-15-unknown-domain-fallback-design.md`: the goal that local
accounts keep working on applications with an unknown-domain provider, and the non-goal of locking admins out of
such applications, now apply to the portal only.

### Administrator sign-in (dogfooding)

The portal is itself a Hydra client (`thermis-admin-portal`), seeded on deploy (`apps/backend-api/src/scripts/seed.ts`:
RBAC roles, built-in identity scopes, the *Standard* (30-minute tokens) and *High Security* token policies,
the local identity provider and bootstrap administrator, the portal client; no sample API resources). The API acts as a confidential BFF. It performs the code exchange with PKCE and nonce, maps the ID token `sub` to an `Administrator` (or links an invitation by verified e-mail), and issues an opaque HttpOnly session cookie. CSRF protection uses an Origin / Sec-Fetch-Site check plus a session-bound `X-CSRF-Token`.

## Code structure of the management API (`apps/backend-api`)

The API uses a layered (Clean Architecture) structure, the same split a .NET solution uses with
`*.Api`, `*.Application`, `*.Domain` and `*.Infrastructure` projects. Every module follows it:
applications, identity providers, e-mail domains, the catalog (scopes, API resources + permissions,
token policies), the audit log, reconciliation, administrators + local accounts, security (keys,
tokens, sessions), the dashboard, password history, administrator sign-in, and the private API of
the login app and Hydra's token hook (`application/login-support`, `api/controllers/internal.controller.ts`).

```
src/
  api/controllers/      HTTP only: route, permission, input validation, status code   (≈ Thermis.Api/Controllers)
  application/<module>/ use cases + ports (interfaces they depend on)                  (≈ Thermis.Application)
  domain/<module>/      entities and business rules; no Prisma, Express or Hydra SDK   (≈ Thermis.Domain)
  infrastructure/       Prisma repositories, Hydra/OIDC clients                         (≈ Thermis.Infrastructure)
  composition-root.ts   picks the implementation for every port                        (≈ Program.cs service registration)
```

Dependencies point inwards only: `api → application → domain`, and `infrastructure` implements the
interfaces in `application/<module>/ports.ts`. A use case never imports Prisma or `fetch`.

### Where to look when fixing a bug (applications)

| Symptom | File |
|---|---|
| Wrong status code, header, permission or request validation | `api/controllers/applications.controller.ts` (schemas: `packages/shared/src/applications.ts`) |
| A rule is wrong (who may update/disable/rotate, token TTL defaults, reference validation) | `domain/applications/application.rules.ts` |
| History summary / "what changed" is wrong | `domain/applications/application.snapshot.ts` |
| Wrong order of steps, missing audit entry, Hydra rollback | `application/applications/application-command.service.ts`, `application-provisioner.ts` |
| Wrong field in a response | `application/applications/application.mapper.ts` |
| Wrong or slow query, data not saved | `infrastructure/persistence/prisma-application.repository.ts` |
| Wrong endpoint URLs shown to app owners | `infrastructure/oidc/oidc-endpoints.provider.ts` |
| Hydra client document (scopes, lifespans, metadata) | `hydra/client-mapper.ts` |

### Where to look when fixing a bug (identity providers, e-mail domains)

| Symptom | File |
|---|---|
| Wrong status code, permission, rate limit or request validation | `api/controllers/identity-providers.controller.ts`, `email-domains.controller.ts` (schemas: `packages/shared/src/identity-providers.ts`) |
| A rule is wrong (secret required, one local provider, slug, delete blocked, health roll-up) | `domain/identity-providers/identity-provider.rules.ts` |
| Wrong Microsoft authority / discovery URL / issuer check (Entra ID, B2C, External ID, generic) | `domain/identity-providers/provider-adapters.ts` |
| Domain mapping rejected or "already mapped" | `domain/identity-providers/email-domain.rules.ts`, `application/email-domains/email-domain.service.ts` |
| Create/update/delete flow, secret encryption, history or audit entry | `application/identity-providers/identity-provider-command.service.ts` |
| "Discover" / "Test" results and their logs | `application/identity-providers/provider-health.service.ts`, `provider-metadata.resolver.ts` |
| Network call to the upstream provider (SSRF guard, proxy, TLS/JWKS/token checks) | `infrastructure/oidc/server-kit-oidc-provider-probe.ts` → `packages/server-kit` |
| "Does this account exist?" lookup in Microsoft Graph (login page) | `infrastructure/microsoft-graph/directory-lookup.ts` |
| Wrong query or data not saved | `infrastructure/persistence/prisma-identity-provider.repository.ts`, `prisma-email-domain.repository.ts` |

An update's "what changed" (history summary and audit `details.changes`) diffs `settingsOf(stored)`
against `settingsFromInput(input, metadata)` in `identity-provider.rules.ts`. Both build the same shape
with the same normalisation the columns are written with (empty string = null, tenant ids lowercase,
claim mappings sorted), so a field that shows up as changed when it was not is fixed there. The
history row itself still stores `configSnapshot` (the input without the secret, plus metadata).

### Where to look when fixing a bug (catalog: scopes, API resources, token policies)

| Symptom | File |
|---|---|
| Wrong status code, permission or request validation | `api/controllers/catalog.controller.ts` (schemas: `packages/shared/src/catalog.ts`) |
| A rule is wrong (rename/delete blocked, built-in scope, audience change, default policy) | `domain/catalog/catalog.rules.ts` |
| Wrong order of steps, missing history or audit entry, wrong "already exists" message | `application/catalog/scope.service.ts`, `api-resource.service.ts`, `token-policy.service.ts` |
| Wrong field in a list response | `application/catalog/catalog.mapper.ts` |
| Wrong query, sort order or count, data not saved | `infrastructure/persistence/prisma-scope.repository.ts`, `prisma-api-resource.repository.ts`, `prisma-token-policy.repository.ts` |

Each aggregate has its own repository and service, so a fix in one cannot affect the others.
Create/update return the stored row rather than a DTO (as the API always has); the audit entry of
`permission.deleted` has no `targetName`. Both are pinned by `test/integration/catalog.test.ts`.
Editing a token policy changes Hydra only when each affected application is next saved; the update
response lists those applications.

### Where to look when fixing a bug (audit log, configuration history)

| Symptom | File |
|---|---|
| Wrong filter, sort order or page on the "Audit log" page | `infrastructure/persistence/prisma-audit-log.repository.ts` (`auditLogWhere`) |
| Wrong field in an audit-log response | `application/audit/audit-log-query.service.ts` |
| A secret ends up in an audit record or history snapshot | `security/redact.ts` (applied in `infrastructure/persistence/prisma-audit-log.ts`) |
| Wrong actor/IP/user agent on a record, history version numbering | `infrastructure/persistence/prisma-audit-log.ts` |
| Failure records (outcome, error message) | `domain/audit/audit-entry.ts` (`failureEntry`) |

Use cases never write audit records themselves: they call `uow.audit(...)` / `uow.recordHistory(...)`
on their unit of work (same transaction as the change), or `AuditTrail.recordFailure` for failures
that must survive a rollback. The `AuditEntry` type lives in `domain/audit`, so the application layer
does not depend on Prisma. Modules not yet migrated import the writers from
`infrastructure/persistence/prisma-audit-log.ts` directly.

### Where to look when fixing a bug (reconciliation PostgreSQL ↔ Hydra)

| Symptom | File |
|---|---|
| Client reported in the wrong bucket (drifted / missing / orphaned / unmanaged / stale) | `application/reconciliation/reconciliation.service.ts` (`run`) |
| Wrong drift fields or sync detail text, stale threshold, orphan-delete rules | `domain/reconciliation/reconciliation.ts` |
| "Restore" picks the wrong history version or fails | `application/reconciliation/reconciliation.service.ts` (`restore`, `lastRestorable`) → the normal application update |
| Sync status not written, wrong history row read | `infrastructure/persistence/prisma-reconciliation.repository.ts` |
| Scheduled run (every 10 min, no audit entry) / CLI `yarn reconcile` | `server.ts`, `scripts/reconcile.ts` (both use `createReconciliationService`) |

A restore does not write to Hydra itself: it re-applies the newest valid history version through
`ApplicationCommandService.update` (injected as the `ApplicationUpdater` port), so the same saga,
history and audit apply as for an edit in the portal.

### Where to look when fixing a bug (administrators, local accounts)

| Symptom | File |
|---|---|
| Wrong status code, permission or validation on `/api/administrators/*` | `api/controllers/administrators.controller.ts` (schemas: `packages/shared/src/catalog.ts`) |
| Self-protection (cannot suspend/demote/delete yourself), lock flag | `domain/administrators/administrator.ts` |
| Invite / role change / suspend (sessions revoked) / delete, audit entries | `application/administrators/administrator.service.ts` |
| Local account create / reset password / enable-disable, list without the hash | `application/administrators/local-account.service.ts` |
| Wrong query, roles not saved, sessions not revoked | `infrastructure/persistence/prisma-administrator.repository.ts`, `prisma-local-account.repository.ts` |
| Password hashing (scrypt parameters) | `security/password.ts` (injected as the `PasswordHasher` port) |
| TOTP codes, enrolment, recovery codes, MFA lockout | `application/login-support/local-mfa.service.ts`; TOTP maths in `domain/login/totp.ts` |
| MFA pages (`/login/mfa*`), `thermis_mfa` cookie | `apps/backend-auth/src/api/routes/mfa.routes.ts`, `cookies.ts` |
| Reset MFA (portal) and the emergency script | `application/login-support/local-mfa.service.ts` (`reset`), `scripts/reset-local-mfa.ts` |

Local accounts are served under `/api/administrators/local-accounts` but use the
identity-provider permissions. Known quirk kept by the refactor: reset-password and status change
answer 404 for any failed update, not only a missing account (see `prisma-local-account.repository.ts`).

### Where to look when fixing a bug (security: signing keys, tokens, user sessions)

| Symptom | File |
|---|---|
| Wrong permission, validation, `no-store` header or rate limit (30/min per admin on changes) | `api/controllers/security.controller.ts` |
| Key list / rotation (and its audit) | `application/security/signing-key.service.ts`; private key filtering in `hydra/hydra-admin.ts` (`toPublicJwk`) |
| Introspection, "revoke all tokens of a client" | `application/security/token.service.ts` |
| User search, consent sessions of a subject, sign a user out | `application/security/session.service.ts`, `infrastructure/persistence/prisma-federated-identity.repository.ts` |

These use cases talk to Hydra through narrow ports (`SigningKeyStore`, `TokenAuthority`,
`SessionAuthority`), so they are unit-tested with fakes in `test/application/security.test.ts`
without rotating real keys. Known quirk kept by the refactor: `redact` treats every key containing
"token" as secret, so `tokenUse` in the `token.introspected` audit entry is stored as `[REDACTED]`.

### Where to look when fixing a bug (dashboard)

| Symptom | File |
|---|---|
| A figure, series or sort order on a dashboard card is wrong | `domain/dashboard/dashboard.ts` (pure, unit-tested in `test/domain/dashboard.test.ts`) |
| Wrong time window, missing names on sign-in rows, Hydra status | `application/dashboard/dashboard-query.service.ts` |
| Wrong or slow query | `infrastructure/persistence/prisma-dashboard.read-model.ts` |

### Where to look when fixing a bug (password history, Azure AD B2C)

| Symptom | File |
|---|---|
| Password wrongly accepted/rejected (username parts, reuse, expiry date, trimming) | `domain/password-history/password-history.ts` |
| API key check, order of checks, response outcome | `application/password-history/record-password-change.ts` |
| Concurrency / locking per username, query order | `infrastructure/persistence/prisma-password-history.store.ts` |
| Endpoint, logging | `api/controllers/internal.controller.ts` (`/internal/v1/password-history`) |

### Where to look when fixing a bug (administrator sign-in)

| Symptom | File |
|---|---|
| Redirect, session cookie (HttpOnly, SameSite, Max-Age), `/me`, logout response | `api/controllers/auth.controller.ts` (rate limit 30/min per IP in `app.ts`) |
| Who may sign in, invitation linking, unsafe `returnTo`, error reasons | `domain/auth/admin-sign-in.ts` |
| Order of the sign-in steps, session row, audit entries | `application/auth/admin-sign-in.service.ts` |
| Authorization URL, PKCE/nonce, code exchange, ID token validation, internal Hydra address | `infrastructure/oidc/openid-admin-oidc-client.ts`, `backchannel-url.ts` |
| Login transactions / sessions not stored | `infrastructure/persistence/prisma-admin-sign-in.repository.ts` |

`test/integration/auth.test.ts` runs the real authorization-code flow against the local Hydra and
accepts the login/consent requests through the Hydra admin API (no login app needed), so every
callback branch is covered with genuinely signed ID tokens.

Domain rules are pure functions with unit tests in `test/domain/` (no database needed); use cases
with fakes for their ports go in `test/application/`. End-to-end
behaviour is covered by `test/integration/*.test.ts` (`RUN_INTEGRATION=1`, needs PostgreSQL + Hydra
+ the OIDC gateway + `yarn dev:api` running, and `ALLOW_INSECURE_DISCOVERY=true` for the
identity-provider tests, which use the local Hydra as the upstream provider).

### Where to look when fixing a bug (login app support API, token hook)

| Symptom | File |
|---|---|
| Wrong status, service-token / hook-key check, request validation on `/internal/v1/*` | `api/controllers/internal.controller.ts` |
| Login page shows the wrong providers, home-realm routing, provider config, consent page data | `application/login-support/login-page.service.ts` |
| Local password check, lockout, federated subject, profile of a subject, auth events | `application/login-support/sign-in.service.ts`; rules in `domain/login/login.ts` |
| Token refused or missing permissions/static claims | `domain/token-hook/token-hook.ts`, `application/login-support/token-hook.service.ts` (5 s policy cache) |
| Wrong query | `infrastructure/persistence/prisma-login-support.repository.ts` |
| Token statistics on the dashboard | `infrastructure/persistence/token-issuance-buffer.ts` |
| Federated sign-in refused as "Sign-in expired" / replay | `consumeFederationTransaction` in `sign-in.service.ts`, table `FederationTransactionUse` |

Login context and the token-hook policy are cached for 5 seconds: disabling an application or a
provider takes effect within that time. Covered by `test/integration/internal.test.ts`.

### Adding a module or a feature

1. Put the rules in `domain/<module>/` as pure functions and unit-test them in `test/domain/`.
2. Declare what the use cases need in `application/<module>/ports.ts`; write the use cases against
   those interfaces (test them with fakes in `test/application/`).
3. Implement the ports in `infrastructure/`. `infrastructure/persistence/prisma-transaction.ts` gives
   the transaction runner (unique violation → `UniqueConstraintError`) and a base unit of work with
   history + audit; `PrismaAuditTrail` writes audit records outside a transaction.
4. Wire it in `composition-root.ts`; add the router in `api/controllers/` and give it the services,
   not `AppContext`.
5. Run `yarn typecheck` and `RUN_INTEGRATION=1 yarn test` (integration files run one at a time:
   they share the local PostgreSQL + Hydra stack). When changing existing behaviour, write a
   characterization test against the old code first.

## Login app (`apps/backend-auth`)

Same layering as the API, for an HTML application:

```
src/
  api/routes/        login (page, local, e-mail first, password reset), federation (upstream IdP +
                     callback), consent, logout, account (Duende-compatible endpoints)
  api/flow-kit.ts    shared pages, the login gate as HTTP, the login page, CSRF, reset cookie
  api/               cookies (CSRF, federation transaction), views, public path, Duende formats
  application/       ports.ts (management API + Hydra admin), login-gate.ts (policy + accept/deny in Hydra)
  domain/            login-policy, consent-session (token claims), federation (claims -> profile),
                     home-realm, reauth
  infrastructure/    Hydra admin client, management API client, upstream OIDC (openid-client), B2C fix
```

| Symptom | File |
|---|---|
| Application refused at sign-in (not registered, disabled, PKCE) | `domain/login-policy.ts`, `application/login-gate.ts` |
| Wrong claims in ID / access token after consent | `domain/consent-session.ts` |
| Wrong profile, subject or tenant check for an upstream sign-in | `domain/federation.ts` |
| E-mail-first routing, password reset target | `domain/home-realm.ts` |
| Page content, redirects, cookies | `api/routes/*.routes.ts`, `api/flow-kit.ts` |

Flows are covered end to end with a fake Hydra and management API in `test/flows.test.ts`.

**Federation transactions are single use.** The transaction (state, nonce, PKCE verifier, login
challenge) travels in an encrypted cookie (JWE, 10 minutes), which on its own would accept a recorded
copy until it expires. The callback therefore marks it used through
`POST /internal/v1/federation-transactions/consume` (table `FederationTransactionUse`, keyed by the
SHA-256 of the state, so every replica sees it); a second use is refused ("Sign-in expired", auth
event `LOGIN_REJECTED` / `transaction_replayed`). If the management API cannot answer, the callback
fails closed (503). Expired rows are deleted by the API at most once a minute.

## Logging

All Node services follow one convention (`packages/server-kit/src/logging.ts`; the dependency-free
gateway mirrors it in `tools/oidc-gateway/src/logger.mjs`):

| Variable | Values | Effect |
|---|---|---|
| `LOG_ENABLED` | `true` (default) / `false` | logging on/off |
| `LOG_LEVEL` | `error`, `warn`, `info` (default), `debug`, `trace` | lowest level written |
| `LOG_FORMAT` | `json` (default; `pretty` in development) | one JSON line per event, or human readable |

Every line carries `time` (ISO), `level` (text), `service` (`thermis-api`, `thermis-auth`,
`oidc-gateway`) and `msg`; errors carry `err` with type, message and stack; secrets are redacted.
Errors reach the log from one place per service: the API's `errorHandler` (5xx and unhandled), the
login app's error handler, the gateway's request handler, plus `uncaughtException` (fatal, process
exits and is restarted) and `unhandledRejection` handlers. Hydra logs JSON too (`LOG_FORMAT=json`;
`LOG_LEVEL` is shared).

**Shipping to Grafana (Loki).** Applications only write to stdout; Grafana Alloy collects it:

| Where | How |
|---|---|
| docker-compose | `docker compose --profile observability up -d` starts Loki, Alloy (`infra/observability/alloy/docker.alloy`, reads the containers through the Docker socket) There is no Grafana in the stack: the company's Grafana (Grafana Cloud) is used, with the dashboards in `infra/observability/dashboards` imported there. Company/central Loki: set `LOKI_URL` (base URL, e.g. `http://10.248.131.134:80`), `LOKI_LABEL_KEY` / `LOKI_LABEL_VALUE` (e.g. `app` / `cist_thermis_stg`) and start only `alloy`; `LOKI_ENABLED=false` sends nothing. These match the `Loki` block (`IPConfig`, `Key`, `Value`, `IsEnabled`) of the company's other apps. Retention: `LOKI_RETENTION` (default 14 days). |

Labels are kept few so queries stay fast: `stack="thermis"`, `service_name` (compose service name), `level` (Hydra's `warning` becomes `warn`) and the fixed `LOKI_LABEL_KEY=LOKI_LABEL_VALUE` label when set. Everything else stays in the line, e.g.
`{stack="thermis", service_name="api", level="error"} | json | reqId="..."`. Turning a service's logging off
or down (`LOG_ENABLED`, `LOG_LEVEL`) needs only a restart.

## Operations

- **Backup and restore.** Two databases (`thermis`, `hydra`) plus `THERMIS_ENCRYPTION_KEYS` and Hydra's
  `SECRETS_SYSTEM`: `scripts/ops/backup-db.sh` / `restore-db.sh`, runbook in `docs/backup-restore.md`.
- **Request id.** Every service takes `X-Request-Id` from its caller (or creates one), returns it,
  writes it into every log line (`requestId`) and sends it on: gateway → Hydra / SAML bridge, login app →
  API and Hydra admin, API → Hydra. One sign-in is one id in Loki: `{stack="thermis"} |= "<id>"`.
  Error pages of the SAML bridge show a correlation id that points at the log line with the cause.
- **Metrics and alerts.** api, auth, gateway and saml-bridge serve Prometheus metrics on `METRICS_PORT`
  (9464, never routed publicly): `http_requests_total` / `http_request_duration_seconds` by route
  pattern, process and event-loop metrics, plus `thermis_auth_events_total`,
  `gateway_upstream_rejected_total`, `gateway_token_cache_lookups_total`, `saml_responses_total`,
  `saml_requests_rejected_total`. The stack runs no Prometheus: an external scraper (e.g. the company's
  Grafana Alloy / Grafana Cloud) must collect `METRICS_PORT`. Reference alert rules in
  `infra/observability/prometheus/alerts.yml` and the dashboard "Thermis / Thermis metrics" are meant to be
  imported there; without a scraper there are no metrics and no alerts.
  The gateway exposes metrics only with `GATEWAY_WORKERS=1` (one process per port).
- **Timeouts.** Calls to Hydra from the API and the login app give up after `HYDRA_TIMEOUT_MS`
  (10 s); the login app's calls to the internal API after 5 s.
- **Rate limits across replicas.** express-rate-limit counts per process; with several api/auth instances set
  `RATE_LIMIT_STORE_URL` (Redis) so the limits hold for the whole deployment. If the store is down the
  limits are skipped (logged) rather than blocking sign-ins; local-account lockout stays in PostgreSQL.
- **Scaling.** api, auth, portal, gateway, Hydra and the SAML bridge are stateless: scale out with more
  containers or more servers behind Nginx (add them to the `upstream` groups). Budget database
  connections for the largest number of instances (see *Hydra database pool* above).
- **Hydra janitor.** Hydra never deletes expired tokens or finished login/consent requests; the
  tables grow until every query slows down. `hydra janitor` (part of the Hydra binary, free) removes
  rows that can no longer be used and are older than 24 hours: docker-compose service `hydra-janitor`
  (`HYDRA_JANITOR_INTERVAL_SECONDS`), local `scripts/hydra-janitor.sh`.
- **Migrations and seed (docker-compose).** The one-shot service `api-migrate` runs `prisma migrate
  deploy` and the idempotent seed at every `docker compose up`, then exits; `api` starts only after it
  succeeded, so restarting (`docker compose restart api`, a crash) or scaling the api never runs them
  again, and `docker compose up -d --no-deps api` skips them entirely. `THERMIS_AUTO_MIGRATE=false`
  when a DBA applies the migration SQL by hand (then record it: `prisma migrate resolve --applied
  <name>`, or the next automatic run tries to apply it again and fails); `THERMIS_AUTO_SEED=false`
  skips the seed. Long-running services restart `unless-stopped` (crash, server reboot); one-shot
  services retry `on-failure` only.
  The seed only creates missing rows: an existing *Standard* policy keeps its lifetimes (change it in
  the portal), and API resources created by earlier seeds stay until deleted in the portal.
- **Gateway behind Nginx.** The issuer host routes `/connect/`, `/oauth2/`, `/.well-known/`, `/userinfo`
  and `/saml/` to the gateway (`infra/nginx/stg-thermis.conf.template`), which forwards to Hydra's
  public port. Without it the Duende-style `/connect/*` paths do not exist.
- **Running Hydra without `--dev`.** `--dev` allows `http://` issuer/URLs and non-secure cookies;
  never use it in production. docker-compose runs Hydra **without** `--dev` by default; only a local
  stack served over `http://` sets `HYDRA_SERVE_FLAGS=--dev` in `.env`. Without it Hydra refuses an `http://` issuer and sets `Secure` cookies, so TLS must terminate in
  front of it (reverse proxy) and the public URLs (`HYDRA_ISSUER`, login/consent/logout URLs,
  `PORTAL_ORIGIN`, `AUTH_APP_PUBLIC_URL`) must all be `https://`.

## Data ownership and consistency

* **Hydra is the source of truth** for OAuth client protocol configuration. Thermis mirrors the desired state (`OAuthClient`, `RedirectUri`, `PostLogoutRedirectUri`, `ApplicationScope`) and a SHA-256 hash of the canonical Hydra client for drift detection.
* **PostgreSQL is the source of truth** for business metadata, provider configuration, assignments, RBAC, audit, and history.

The two stores cannot share a transaction, so writes follow a **saga with compensation**:

| Operation | Order | Compensation |
|---|---|---|
| Register | DB row `PROVISIONING` → Hydra create → Hydra lifespans → DB mirror + `ACTIVE` | Delete Hydra client, mark `FAILED` (re-save retries) |
| Update | Snapshot Hydra → Hydra PUT + lifespans → DB update (optimistic `version`) | Restore Hydra snapshot |
| Delete | Hydra delete (idempotent) → DB delete | Reconciliation reports leftovers |
| Rotate secret | Hydra PATCH → DB credential metadata | — (secret already shown once) |

**Reconciliation** (`/reconciliation`, the CLI `yarn workspace @thermis/api reconcile`, and in-process every `RECONCILIATION_INTERVAL_MINUTES`, default 10) reports these cases:

* drifted clients (with the changed fields),
* clients missing in Hydra,
* orphaned Thermis-created clients,
* unmanaged clients,
* stalled `PROVISIONING` rows.

Repairs are explicit administrator actions: *restore from history* or *delete orphan*.

## Hydra limitations surfaced honestly

* **Single client secret.** Rotation invalidates the old secret immediately. The UI warns and shows the new secret once.
* **No client disabled flag.** Disable is enforced by the login app and the token hook, and existing tokens and consent sessions are revoked. JWT access tokens already issued remain valid until expiry.
* **Global settings.**
  * PKCE enforcement and the refresh-token rotation grace period are global.
  * Per-client PKCE for confidential clients is enforced by the login app.
* **Token policy changes** reach Hydra when each application is next saved, because Hydra stores lifespans per client. The API returns the affected applications.
* **Token hook availability.** Hydra calls the token hook on every grant. If the management API's internal listener is down, token issuance fails closed. Run it highly available (≥2 instances).
