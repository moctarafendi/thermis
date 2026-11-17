# Management API specification

Base URL: `/api`. Browsers reach it only through the portal's same-origin proxy.

**Conventions**

* JSON in and out. Request bodies are validated with the Zod schemas in [`packages/shared`](../packages/shared/src). Those same schemas drive the portal forms.
* **Authentication** uses the `thermis_session` HttpOnly cookie (`__Host-` prefix and `Secure` in production), issued by `/api/auth/callback`.
* **CSRF protection:**
  * every non-GET request needs `X-CSRF-Token` (from `GET /api/auth/me`),
  * the `Origin` header must equal the portal origin,
  * `Sec-Fetch-Site` must be `same-origin`.
* **Errors** have the shape `{ "error": { "code", "message", "requestId", "details?": [{ "path", "message" }] } }`. Codes: `VALIDATION_FAILED` (422), `UNAUTHENTICATED` (401), `FORBIDDEN` / `CSRF_FAILED` (403), `NOT_FOUND` (404), `CONFLICT` / `VERSION_CONFLICT` (409), `RATE_LIMITED` (429), `UPSTREAM_ERROR` (502), `HYDRA_UNAVAILABLE` (503).
* **Optimistic locking:** `PUT` on applications and identity providers requires the current `version` and returns `409 VERSION_CONFLICT` when it is stale.
* **Responses that contain secrets** are sent with `Cache-Control: no-store`, and so is every other response.
* **Rate limits:** 300 requests/min per IP overall, 30/min for `/auth/*`, 20/min per admin for outbound provider calls, 30/min for token and key operations.

## Authentication

| Method | Path | Permission | Description |
|---|---|---|---|
| GET | `/auth/login?returnTo=/path` | — | Starts OIDC code + PKCE against Hydra (client `thermis-admin-portal`). |
| GET | `/auth/callback` | — | Code exchange; validates state, nonce, issuer, signature; creates the session. |
| GET | `/auth/me` | session | `{ id, email, displayName, roles[], permissions[], csrfToken }` |
| POST | `/auth/logout` | session | Revokes the session; returns `{ logoutUrl }` (Hydra end-session). |

## Dashboard

| Method | Path | Permission | Description |
|---|---|---|---|
| GET | `/dashboard` | `dashboard:read` | Application/provider counts, 24h sign-in and token series (hourly), provider health, recent audit events, Hydra reachability. |

## Applications

| Method | Path | Permission | Description |
|---|---|---|---|
| GET | `/applications?q&type&status&environment&page&pageSize&sort&order` | `applications:read` | Paginated list. |
| POST | `/applications` | `applications:write` | Register (saga). Body: `{ general, oauth, identityProviders, token }`. Returns `IssuedCredentials` with `clientSecret` **once**. |
| GET | `/applications/endpoints` | `applications:read` | Issuer, discovery, authorize, token, userinfo, JWKS, end-session, revocation URLs. |
| GET | `/applications/{id}` | `applications:read` | Detail merged with the live Hydra client; includes `sync.status`. |
| PUT | `/applications/{id}` | `applications:write` | Full update `{ …, version }`. A `FAILED` application is re-provisioned. |
| DELETE | `/applications/{id}` | `applications:delete` | Deletes the Hydra client (tokens and consent cascade), then the DB rows. |
| POST | `/applications/{id}/rotate-secret` | `applications:credentials` | New secret returned once; the old one stops working immediately. |
| POST | `/applications/{id}/disable` | `applications:write` | `{ reason? }`. Token hook denies grants; access tokens and consent sessions are revoked. Returns `{ warnings[] }`. |
| POST | `/applications/{id}/enable` | `applications:write` | Re-enables the application. |
| PUT | `/applications/{id}/permissions` | `applications:write` | `{ permissionIds[] }`. |
| GET | `/applications/{id}/history` | `applications:read` | Versioned, sanitized configuration snapshots. |
| GET | `/applications/{id}/activity` | `applications:read` | Audit events + authentication events. |

**Profile rules** (enforced on both client and server, see `APPLICATION_PROFILES`):

| Type | Client | Auth methods | Grants | Redirect URIs | PKCE |
|---|---|---|---|---|---|
| WEB | confidential | `client_secret_basic`, `client_secret_post`, `private_key_jwt` | `authorization_code` (+`refresh_token`) | required, CORS allowed | configurable (enforced by login app) |
| SPA | public | `none` | `authorization_code` (+`refresh_token`) | required, CORS allowed | always |
| NATIVE | public | `none` | `authorization_code` (+`refresh_token`) | required (RFC 8252 forms) | always |
| M2M | confidential | `client_secret_basic`, `client_secret_post`, `private_key_jwt` | `client_credentials` | forbidden | n/a |

**Redirect URI rules:**

* Exact match, absolute URIs only.
* Rejected: wildcards, fragments, embedded credentials, and non-loopback IP literals.
* https is required. http is allowed only for loopback hosts, and never in Production.
* Native apps may use a reverse-domain private-use scheme or `http://127.0.0.1:{port}`.

**Other rules:**

* `refresh_token` requires `offline_access`.
* User-facing apps must allow `openid`; M2M apps cannot request identity scopes.
* `private_key_jwt` takes exactly one of a JWKS URI or an inline **public** JWKS.

## Identity providers

| Method | Path | Permission | Description |
|---|---|---|---|
| GET | `/identity-providers` | `identity-providers:read` | List with health. |
| POST | `/identity-providers/discover` | `identity-providers:write` | `{ type, …type fields }` → `{ metadata, checks[], authority, discoveryUrl }`. SSRF-guarded. |
| POST | `/identity-providers/test` | `identity-providers:write` | Tests an **unsaved** configuration. The submitted secret is used once and never stored. |
| POST | `/identity-providers` | `identity-providers:write` | Create. Body is a discriminated union on `type`: `ENTRA_ID`, `AZURE_AD_B2C`, `ENTRA_EXTERNAL_ID`, `GENERIC_OIDC`, `LOCAL`. |
| GET | `/identity-providers/{id}` | `identity-providers:read` | Detail (never includes the secret; `hasClientSecret` flag). |
| PUT | `/identity-providers/{id}` | `identity-providers:write` | `{ version, provider }`. Omit `clientSecret` to keep the stored one. |
| DELETE | `/identity-providers/{id}` | `identity-providers:write` | Refused while assigned to applications. |
| POST | `/identity-providers/{id}/test` | `identity-providers:read` | Runs and stores a health check. |
| GET | `/identity-providers/{id}/history` | `identity-providers:read` | Configuration history. |

Connection test checks:

* discovery availability,
* issuer consistency,
* authorization, token, JWKS and userinfo endpoints (https and expected hosts),
* `response_type=code`,
* asymmetric ID-token signing algorithms,
* PKCE S256,
* the TLS certificate (trust and expiry),
* the JWKS (public keys only),
* client credential validity, by exchanging an intentionally invalid code (`invalid_grant` ⇒ credentials accepted),
* the required scopes.

## E-mail domains (home-realm discovery)

The sign-in page becomes e-mail first when a provider assigned to the application owns an
active domain (port of the Duende login page and its `RegisteredDomains` table).

| Method | Path | Permission | Description |
|---|---|---|---|
| GET | `/email-domains` | `identity-providers:read` | List with the mapped provider. |
| POST | `/email-domains` | `identity-providers:write` | `{ domain, providerId, groupLabel?, isActive?, description? }`. `@Domain` is normalised to `domain`; LOCAL providers are refused. 409 when the domain is already mapped. |
| PUT | `/email-domains/{id}` | `identity-providers:write` | Same body. |
| DELETE | `/email-domains/{id}` | `identity-providers:write` | |

Provider fields used by the e-mail-first page: `userLookupEnabled` (Microsoft Graph account
check; Entra ID single-tenant, Azure AD B2C, Entra External ID; needs the Graph application
permission `User.Read.All`) and `passwordResetUrl` (target of "Forgot password?").

## Scopes, API resources, permissions, token policies

| Method | Path | Permission |
|---|---|---|
| GET / POST | `/scopes` | `scopes:read` / `scopes:write` |
| PUT / DELETE | `/scopes/{id}` | `scopes:write`. Built-in OIDC scopes cannot be deleted or renamed; assigned scopes cannot be renamed or deleted. |
| GET / POST | `/api-resources` | `scopes:read` / `scopes:write` |
| PUT / DELETE | `/api-resources/{id}` | `scopes:write`. The audience is immutable while assigned. |
| POST | `/api-resources/{id}/permissions` | `scopes:write` |
| DELETE | `/api-resources/{id}/permissions/{permissionId}` | `scopes:write` |
| GET / POST | `/token-policies` | `tokens:read` / `tokens:manage` |
| PUT / DELETE | `/token-policies/{id}` | `tokens:manage`. PUT returns `affectedApplications`. |

## Tokens, keys, sessions

| Method | Path | Permission | Hydra capability |
|---|---|---|---|
| GET | `/security/keys` | `tokens:read` | `getJsonWebKeySet` (private params stripped) + public JWKS |
| POST | `/security/keys/rotate` | `tokens:manage` | `createJsonWebKeySet` `{ set: hydra.openid.id-token \| hydra.jwt.access-token, alg }` |
| POST | `/security/introspect` | `tokens:manage` | `introspectOAuth2Token` `{ token, scope? }` |
| POST | `/security/clients/{clientId}/revoke-tokens` | `tokens:manage` | `deleteOAuth2Token` |
| GET | `/security/identities?q` | `tokens:read` | Thermis identity lookup |
| GET | `/security/sessions?subject` | `tokens:read` | `listOAuth2ConsentSessions` |
| POST | `/security/sessions/revoke` | `tokens:manage` | `revokeOAuth2ConsentSessions` (+ `revokeOAuth2LoginSessions`) |

## Administration

| Method | Path | Permission |
|---|---|---|
| GET | `/audit-logs?q&action&targetType&targetId&actorId&from&to&page&pageSize` | `audit:read` |
| GET | `/audit-logs/actions` | `audit:read` |
| GET | `/administrators`, `/administrators/roles` | `administrators:read` |
| POST | `/administrators` (invite) | `administrators:manage` |
| PUT / DELETE | `/administrators/{id}` | `administrators:manage` (cannot suspend/demote/delete yourself) |
| GET | `/administrators/local-accounts` | `identity-providers:read` |
| POST | `/administrators/local-accounts`, `…/{id}/reset-password`, `…/{id}/status` | `identity-providers:write` |
| POST | `/reconciliation/run` | `system:reconcile` |
| POST | `/reconciliation/applications/{id}/restore` | `system:reconcile` |
| DELETE | `/reconciliation/orphans/{clientId}` | `system:reconcile` |

## Internal API (port 4001, private network only)

| Method | Path | Caller | Auth |
|---|---|---|---|
| GET | `/internal/v1/login-context?client_id` | login app | `Authorization: Bearer INTERNAL_SERVICE_TOKEN` |
| GET | `/internal/v1/providers/by-slug/{slug}` | login app | bearer (only listener that ever returns a decrypted IdP secret) |
| POST | `/internal/v1/home-realm` | login app | bearer. `{ email }` → `invalid_email` / `unknown_domain` / `inactive_domain` / `ok` with provider, lookup (`found`, `not_found`, `unavailable`, `skipped`) and password reset URL |
| POST | `/internal/v1/identities/resolve` | login app | bearer |
| GET | `/internal/v1/identities/{subject}` | login app | bearer |
| POST | `/internal/v1/local/verify` | login app | bearer |
| GET | `/internal/v1/consent-context?client_id` | login app | bearer |
| POST | `/internal/v1/auth-events` | login app | bearer |
| POST | `/internal/v1/hooks/token` | Hydra | `X-Thermis-Hook-Key` |

## Health

`GET /health/live` reports process liveness. `GET /health/ready` checks the database and Hydra, and is served on both listeners.

## Roles

| Role | Permissions |
|---|---|
| Super Administrator | all |
| Identity Administrator | all `:read`, `identity-providers:write`, `scopes:write`, `tokens:manage` |
| Application Administrator | `dashboard:read`, `applications:*`, `identity-providers:read`, `scopes:read`, `tokens:read` |
| Read Only Auditor | all `:read` (including `audit:read`) |
