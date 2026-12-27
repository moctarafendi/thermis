# Security checklist

Status key: ✅ implemented and covered by an automated or end-to-end test · ☑️ implemented · 🔧 deployment responsibility.

## Protocol security (delegated to Ory Hydra)

| Control | Status | Where |
|---|---|---|
| Hydra issues every token. Upstream tokens are validated, then discarded; they are never forwarded. | ✅ | `apps/backend-auth/src/routes/flows.ts`; `scripts/e2e/federation.py` |
| No custom token signing or crypto for tokens. Keys are generated and held by Hydra. | ✅ | `security/keys/rotate` → `createJsonWebKeySet` |
| Authorization Code + PKCE (S256), forced for public clients by Hydra config | ✅ | `infra/hydra/hydra.yml` (`pkce.enforced_for_public_clients`) |
| Per-application PKCE for confidential clients | ✅ | Login app inspects `request_url` |
| Strict redirect URI validation (exact, https, no wildcard/fragment/userinfo/IP literal, RFC 8252 native) | ✅ | `packages/shared/src/redirect-uri.ts` + tests |
| Public clients never receive secrets (`token_endpoint_auth_method=none`) | ✅ | profile rules + integration test |
| `private_key_jwt` accepts public JWKS only | ✅ | `oauthSchema` (rejects `d,p,q,dp,dq,qi,k`) |
| Refresh token rotation with reuse rejection | ✅ | Hydra; verified in the federation E2E |
| Disabled applications cannot obtain tokens (any grant) | ✅ | token hook 403 + login-app gate; integration + E2E |
| `/connect/introspect` requires an authenticated caller (active Bearer access token, or a Basic M2M client verified by Hydra); caller secrets are never logged or stored | ✅ | `tools/oidc-gateway/src/introspection.mjs`; gateway tests + `introspect-basic.test.ts` |

## Federation (relying party)

| Control | Status | Where |
|---|---|---|
| State, nonce, PKCE, issuer, signature (JWKS), audience, azp, expiry validation | ✅ | `openid-client` `authorizationCodeGrant` |
| Federation transaction stored in an encrypted, authenticated, state-bound, 10-minute cookie (JWE `dir`/A256GCM) | ☑️ | `apps/backend-auth/src/state.ts` |
| Entra multi-tenant: `{tenantid}` issuer resolved per token plus an explicit tenant allow-list | ✅ | `federation.ts` `tenantAllowed` + unit test |
| Stable subject: Entra `tid:oid` instead of the pairwise `sub`; no cross-provider e-mail auto-linking | ✅ | `upstreamSubject`, `FederatedIdentity` unique key |
| `email_verified` only from the IdP, or when the admin marks the directory as trusted | ✅ | `mapProfile` + unit test |
| Login hint and `prompt=login` / `max_age` propagated upstream | ☑️ | `/login/federate` |

## SSRF protection (discovery, JWKS, token endpoint, TLS probe)

| Control | Status | Where |
|---|---|---|
| https only (loopback http only when `ALLOW_INSECURE_DISCOVERY`, which is rejected in production) | ✅ | `packages/server-kit/src/safe-fetch.ts`, `config/env.ts` |
| Every resolved IP is checked at **connect time**, defeating DNS rebinding | ✅ | guarded `lookup` on the undici Agent; `localtest.me` test |
| Private, loopback, link-local, CGNAT, multicast, reserved and IPv4-mapped ranges refused | ✅ | `isPublicAddress` + tests (`169.254.169.254`, `::ffff:127.0.0.1`…) |
| No redirects; 8s timeout; 512 KB response cap; JSON content-type check | ☑️ | `safeFetch` |
| Per-provider host allow-lists (Microsoft hosts, B2C host, ciamlogin hosts) plus an optional global list for generic OIDC | ✅ | `provider-adapters.ts` |
| Issuer validated against the expected value per provider type; endpoints must be on expected hosts | ✅ | `validateMetadata`; checked against live Microsoft metadata |

## Management API

| Control | Status | Where |
|---|---|---|
| Hydra Admin API never exposed (127.0.0.1 locally; in docker-compose port 4445 is not published and Nginx does not route it) | ☑️ 🔧 | `hydra.yml`, `infra/docker/docker-compose.yml`, `infra/nginx/stg-thermis.conf.template` |
| All admin operations go through the API; RBAC enforced per route | ✅ | `requirePermission`; auditor RBAC test |
| Session: opaque random cookie, SHA-256 stored, HttpOnly, SameSite=Lax, Secure + `__Host-` in production, absolute and idle timeouts | ☑️ | `http/middleware.ts`, `auth.routes.ts` |
| CSRF: Origin + Sec-Fetch-Site + session-bound token | ✅ | `csrfProtection`; integration test |
| No CORS on the API (same-origin proxy) | ☑️ | `app.ts` |
| Input validation with Zod on every body and query | ☑️ | `parse()` |
| Rate limiting (global, auth, outbound, sensitive token ops, local login) | ☑️ | `express-rate-limit` |
| Security headers (helmet, CSP on the API and login app, frame denial, no-store) | ☑️ | `app.ts`, `apps/backend-auth/src/app.ts`, `next.config.ts` |
| Optimistic concurrency on mutable configuration | ✅ | `version` + integration test |
| Internal listener on a separate port with bearer / hook-key auth (constant-time compare) | ☑️ | `internal.routes.ts` |

## Secrets

| Control | Status | Where |
|---|---|---|
| IdP client secrets encrypted at rest (AES-256-GCM, per-record AAD, key ring with rotation) | ✅ | `security/vault.ts` + tests |
| Key ring from a secret manager (e.g. Azure Key Vault), written to the host's `infra/docker/.env` at deploy time | 🔧 | `infra/docker/.env.example` |
| Hydra client secrets never stored by Thermis; shown once at creation or rotation | ✅ | integration test asserts the secret is absent from detail and audit |
| Secrets never returned by read APIs (`hasClientSecret` flag only) | ☑️ | `toDetail` |
| Private signing keys never leave the API | ✅ | `toPublicJwk`; verified against live keys |
| Logs and audit: passwords, tokens, client secrets, private keys and JWT-shaped strings redacted | ✅ | `security/redact.ts`, pino `redact`, access-log serializers without query strings |
| Local passwords: scrypt N=2^17, timing-equalised for unknown users, lockout after 5 failures | ☑️ | `security/password.ts`, `/local/verify` |
| Local accounts sign in only to the admin portal | ✅ | save rule, login-context guard, seed (`docs/architecture.md`) |
| Two-step verification (TOTP) for local accounts: encrypted secret, hashed one-time recovery codes, replay guard, shared lockout | ✅ | `local-mfa.service.ts`, `/login/mfa*` |
| `LOCAL_ACCOUNT_MFA=off` is an emergency switch only; switching back to `required` does not revoke sessions made while `off` | ☑️ | revoke them from the portal Security page if needed |
| First enrolment is trusted: whoever first signs in with the password of an unenrolled account registers their phone | ☑️ risk accepted | create accounts with a temporary password sent over a separate channel and enrol straight away |
| Bootstrap administrator's recovery codes are stored in the team's password vault | 🔧 | shown once at enrolment; emergency reset: `reset-local-mfa.js <email>` |

## Login app (browser surface)

| Control | Status | Where |
|---|---|---|
| All template output HTML-escaped; no client-side script (`script-src 'none'`) | ✅ | `views.ts` + test |
| CSRF double-submit on login, consent and logout forms (`SameSite=Strict` cookie) | ☑️ | `state.ts` `Csrf` |
| Challenges validated in format and length; Hydra performs the authoritative check | ☑️ | `CHALLENGE_RE` |
| Error page escapes and truncates attacker-controlled `error_description` | ☑️ | `/error` |
| Login rate limit per IP | ☑️ | `localLimiter` |

## Deployment

| Control | Status |
|---|---|
| TLS terminated at Nginx for the public host; https-only PORTAL_ORIGIN enforced in production config | 🔧 `infra/nginx/stg-thermis.conf.template`, `env.ts` |
| Application images run as non-root (`USER node`) | ☑️ `infra/docker/*.Dockerfile` |
| docker-compose `gateway` service non-root (`USER node` in `gateway.Dockerfile`, Node 24.14 like the other services, code built into the image); Redis built from the official release source in `infra/redis/source` (verified against `redis.sha256sums` before it is compiled, offline, without modules or TLS) and run as `user: redis` (uid 999) under tini; Hydra built from the tag source plus vendored Go modules in `infra/hydra/source` (verified against `hydra.sha256sums` before it is compiled, offline, `GOFLAGS=-mod=vendor`), run as `nonroot` (uid 65532) like the official image; its test keys and tokens are the only whole-folder gitleaks exception (`.gitleaks.toml`, three rules) | ☑️ `infra/docker/docker-compose.yml` |
| Containers hardened in docker-compose: read-only root filesystem (tmpfs `/tmp` only, plus Next.js `.next/cache` for the portal), `cap_drop: [ALL]`, `no-new-privileges` for Hydra, api, auth, portal, gateway, SAML bridge and Redis (`x-hardening`). The optional observability services (Loki, Alloy) are not hardened: they write data volumes and Alloy reads the Docker socket | ☑️ `infra/docker/docker-compose.yml` |
| Only ports 3000, 3001 and 4444 published; the host firewall allows them only from the Nginx server | 🔧 `infra/nginx/README-STAGING.md` (firewall section) |
| Hydra without `--dev`: the compose default; only a local http:// stack sets `HYDRA_SERVE_FLAGS=--dev` | ☑️ `infra/docker/docker-compose.yml` |
| Token hook is on the critical path for token issuance: run the API with ≥2 instances (e.g. two servers behind Nginx) | 🔧 |
| Database TLS (`sslmode=require`), backups and point-in-time recovery for both databases | 🔧 |
| Rotate `SECRETS_SYSTEM` using Hydra's rotation procedure (prepend the new secret) | 🔧 |
