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

**Local accounts:** the built-in `LOCAL` identity provider can be assigned only to the admin portal application
(client ID `ADMIN_PORTAL_CLIENT_ID`, default `thermis-admin-portal`). `GET /applications/{id}` returns
`isAdminPortal: boolean` for this. On any other application, `POST` / `PUT` with a `LOCAL` provider in
`identityProviders.providerIds` fails with 422 on `identityProviders.providerIds.<i>`: `'<name>' is the local account
provider; local accounts can only sign in to the admin portal`. Removing `LOCAL` from the portal is still allowed.

`LocalAccountDto.mfa` (in `GET /administrators/local-accounts`) is `"ACTIVE"` when the account has confirmed a TOTP
authenticator, otherwise `"NOT_ENROLLED"` (never enrolled, or enrolment started but not confirmed).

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
permission `User.Read.All`), `passwordResetUrl` (target of "Forgot password?") and
`changePasswordUrl` (target of `/Account/ChangePassword`, see below).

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
| POST | `/administrators/local-accounts/{id}/reset-mfa` | `identity-providers:write`. Clears the TOTP secret and recovery codes, revokes the account's Hydra login sessions and portal sessions; the account enrols again at its next sign-in. Audited (`local_account.mfa_reset`). 404 when the account does not exist |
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
| GET | `/internal/v1/identities/{subject}` | login app | bearer. For a `LOCAL` subject also `mfaRequired` and `mfaEnrolled` (the login app forces an unenrolled local SSO session to sign in again) |
| POST | `/internal/v1/local/verify` | login app | bearer. A correct password answers `mfa: "none" \| "enroll" \| "verify"`; `none` only when `LOCAL_ACCOUNT_MFA=off` |
| POST | `/internal/v1/local/mfa/enroll` | login app | bearer. `{ accountId }` → `{ secret, otpauthUri }` (the pending secret is reused until confirmed) |
| POST | `/internal/v1/local/mfa/confirm` | login app | bearer. `{ accountId, code }` → `{ ok: true, recoveryCodes[10] }` (shown once; the account's Hydra login sessions are revoked first) or `{ ok: false, reason: invalid_code \| locked \| already_enabled }` (`already_enabled`: TOTP is on already, e.g. a double submit) |
| POST | `/internal/v1/local/mfa/verify` | login app | bearer. `{ accountId, code }` → `{ ok: true }` or `{ ok: false, reason: invalid_code \| locked \| not_enrolled }`. A code is accepted once (±1 step) |
| POST | `/internal/v1/local/mfa/recover` | login app | bearer. `{ accountId, code }` → `{ ok: true, remaining }` (one-time code) or `{ ok: false, reason }` as above |
| GET | `/internal/v1/consent-context?client_id` | login app | bearer |
| POST | `/internal/v1/auth-events` | login app | bearer |
| POST | `/internal/v1/hooks/token` | Hydra | `X-Thermis-Hook-Key` |
| POST | `/internal/v1/password-history` | login app | bearer. `{ username, password, apiKey }` → `unauthorized` / `invalid` / `rejected` (code) / `ok` (row) |
| POST | `/internal/v1/change-password-target` | login app | bearer. `{ email }` → `invalid_email` / `not_configured` / `ok` with `url`, `providerId`, `source` (`email_domain` or `default_b2c`) |

## Duende-compatible public endpoints (login app, routed from the issuer host)

Ported from the Duende host so that existing callers only change the base URL. Paths are
case-insensitive, like ASP.NET. Nginx routes them to the login app unchanged
(`infra/nginx/stg-thermis.conf.template`).

### `POST /api/PasswordHistory`

Called by Azure AD B2C before a new password is accepted. Port of `PasswordHistoryController`.

Request (`application/json`, property names case-insensitive):

```json
{ "Username": "budi.santoso@astra.co.id", "Password": "<new password>", "ApiKey": "<System.Web.Helpers.Crypto hash of PASSWORD_HISTORY_API_SECRET>" }
```

Logic, in this order (identical to Duende):

1. `ApiKey` must be a `Crypto.HashPassword` hash (PBKDF2-HMAC-SHA1, 1000 iterations, Duende format)
   of `PASSWORD_HISTORY_API_SECRET` (= Duende `SecretKey`). Otherwise **401** (ProblemDetails).
2. The local part of `Username` is split at `.`; each part, lower-cased and without `-` and digits,
   must not occur in the lower-cased password. Otherwise **400** `PASSWORD_CONTAINS_USERNAME`.
   Like Duende (whose `bannedword.Append(...)` result was discarded), the words "astra" and
   "sunter" are **not** banned.
3. The password (+ `PASSWORD_HISTORY_PEPPER` = Duende `Salted`) must not match the newest
   `PASSWORD_HISTORY_LIMIT` (default 3) stored hashes of the username (case-insensitive).
   Otherwise **400** `PASSWORD_SAME_AS_HISTORY`.
4. The new hash is stored (`expiredDate` = now + 2 months, never used), and only the newest
   `PASSWORD_HISTORY_LIMIT` rows of the username are kept.

Responses:

| Status | Body |
|---|---|
| 200 | `{ "id", "username", "password" (stored hash), "createdDate", "expiredDate" }`; dates as .NET local DateTime (`TZ` of the login app) |
| 400 | `{ "version": "1.0.0", "status": 409, "userMessage", "code", "requestId" }`: HTTP 400 with **409 in the body**, the Azure AD B2C REST error contract Duende used. `userMessage`: `password can't contains username` or `password can't be same from 3 previous one` |
| 400 | Same shape with `"status": 400`, `"code": "INVALID_REQUEST"`: missing/oversized `Username`/`Password` (Duende threw: 500) |
| 400 / 415 | ProblemDetails: malformed JSON / not JSON |
| 401 | ProblemDetails: wrong or missing `ApiKey`, or `PASSWORD_HISTORY_API_SECRET` not configured |
| 429 | More than 300 calls per minute from one IP |

`GET /api/PasswordHistory` answers `Ok` (Duende read the whole table first; Thermis does not).
The password is never logged.

### `GET /Account/ChangePassword?email=&returnurl=&clientid=`

Port of `Pages/Account/ChangePassword`. Without `clientid`, for an unknown client, or when
`returnurl` is not exactly one of the client's registered redirect URIs (Hydra), the page
"Invalid url change password" is shown (HTTP 200, like Duende). Otherwise the return URL is kept
in an encrypted, HttpOnly cookie (1 hour) and the browser is redirected (302) to:

* the `changePasswordUrl` of the identity provider that owns the e-mail domain (Duende: group
  `AIHO-SO` → `ADUrl:ChangePasswordPolicy`); the domain's `isActive` flag is not checked, as in Duende;
* for a domain that is not registered: the `changePasswordUrl` of the first **active** Azure AD
  B2C provider that has one (lowest `displayOrder`, then oldest) — Duende sent every non-AIHO-SO
  address to `ADB2CUrl:ChangePasswordPolicy`.

An invalid e-mail address, or no URL configured, shows the same invalid page.

### `GET /Account/CallbackChangePassword`

Register `{issuer host}/Account/CallbackChangePassword` as the redirect URI of the change password
flows. Redirects (302) to the saved return URL followed by `#`, as Duende did. Unlike Duende, the
return URL is checked again against the client's redirect URIs, and a missing/expired cookie shows
an error page instead of redirecting to `#`.

## End session (`/connect/endsession`, OIDC gateway)

When `id_token_hint` is missing, empty or whitespace only, the gateway removes `id_token_hint`,
`post_logout_redirect_uri` and `state` (query and form body) before forwarding to Hydra, which
would otherwise reject the request. This is Duende's behaviour: the user is signed out and ends on
the logged-out page; there is no redirect back to the application, because without a hint the
client and its post-logout redirect URIs are unknown. A request with a non-blank hint is forwarded
unchanged. Hydra's native `/oauth2/sessions/logout` keeps Hydra's own rules.

## Health

`GET /health/live` reports process liveness. `GET /health/ready` checks the database and Hydra, and is served on both listeners.

## Roles

| Role | Permissions |
|---|---|
| Super Administrator | all |
| Identity Administrator | all `:read`, `identity-providers:write`, `scopes:write`, `tokens:manage` |
| Application Administrator | `dashboard:read`, `applications:*`, `identity-providers:read`, `scopes:read`, `tokens:read` |
| Read Only Auditor | all `:read` (including `audit:read`) |
