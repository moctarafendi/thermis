# Implementation roadmap

## Phase 1: foundation ✅

* Monorepo: `apps/backend-api`, `apps/backend-auth`, `apps/frontend-portal`, `packages/shared`, `packages/server-kit`.
* PostgreSQL schema (Prisma 7) and migrations.
* Ory Hydra v26.2.0: native binary for local development (`scripts/hydra-local.sh`), Docker Compose.
* Management API with a single Hydra Admin adapter (`@ory/hydra-client-fetch` 26.2.0).
* Application CRUD with a saga, compensation, optimistic locking, configuration history and drift detection.
* Four-step registration wizard with type-aware validation shared between UI and API.

## Phase 2: identity providers ✅

* Identity provider registry with SSRF-safe, validated discovery and a "test before save" connection test.
* Separate adapters for:
  * Microsoft Entra ID: single-tenant, and multi-tenant with an allow-list.
  * Azure AD B2C: one provider per policy, custom domains.
  * Entra External ID: ciamlogin.com and custom domains.
  * Generic OIDC: discovery or manual endpoints.
  * Local Identity.
* Discovery verified against live Microsoft metadata: an Entra single-tenant tenant, the `organizations` multi-tenant authority, and a public B2C tenant.
* Client secrets encrypted with AES-256-GCM and per-record AAD.

## Phase 3: login, consent, SSO, tokens ✅

* Login & consent app implementing Hydra's login, consent and logout challenges.
* Federation through openid-client with full token validation, verified end to end against a standards-compliant OpenID Provider (`tools/mock-idp`).
* SSO via Hydra login sessions, gated by per-application provider assignment.
* Scope, API resource and permission catalog. Custom claims at consent; permissions and client-credentials claims via the token hook.
* Token policies mapped onto Hydra per-client lifespans.
* Introspection, client token revocation, consent and login session revocation, signing-key rotation, JWKS view.

## Phase 4: hardening and operations (largely complete)

| Item | Status |
|---|---|
| RBAC (4 roles, 15 permissions), invitations linked on verified e-mail | ✅ |
| Audit log with redaction; audit explorer | ✅ |
| Dashboard: Hydra reachability, provider health, sign-in and token metrics | ✅ |
| Reconciliation: scheduled detection, explicit repair | ✅ |
| Automated tests: shared rules, SSRF guard, vault/redaction, login-app helpers, live-Hydra integration suite, federation E2E script | ✅ |
| Dockerfiles, Docker Compose, Nginx reverse proxy for staging | ✅ written; Compose stack exercised locally (WSL2 load test, Dec 2026) |
| CI (typecheck, lint, unit, build, live-Hydra integration) | ✅ written; not yet run on GitHub |
| Prometheus metrics and OpenTelemetry tracing export | ⏭ next |
| Alerting on provider health and drift | ⏭ next |

## Next increments

1. **Run CI and the container stack.** Execute the GitHub workflow and deploy the Compose stack behind Nginx to staging (`infra/nginx/README-STAGING.md`). Keep secrets out of the repository: `infra/docker/.env` on the host, owner-only, or written from Azure Key Vault at deploy time.
2. **Observability.** Expose `/metrics` (prom-client) on the API and login app. Add OpenTelemetry traces across portal → API → Hydra. Hydra already supports tracing via its `tracing` config.
3. **Ory Kratos adapter** for larger local-identity populations: self-service registration, recovery and MFA. It plugs into the existing `LOCAL` provider type.
4. **SAML federation** via Ory Polis, registered as a Generic OIDC provider.
5. **Front- and back-channel logout** (`frontchannel_logout_uri` / `backchannel_logout_uri` are native Hydra client fields), plus upstream RP-initiated logout.
6. **Granular consent:** let users deselect optional scopes.
7. **Admin step-up:** require an MFA `acr`/`amr` from the upstream IdP for privileged portal actions.
8. **Secret rotation overlap.** Hydra supports a single secret per client. If overlap is required, offer `private_key_jwt` with JWKS key rollover as the recommended path.
9. **Bulk import of existing Duende clients:** map Duende client configuration to the Thermis application schema, with a dry-run report of unsupported settings.
