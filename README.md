# Thermis

Enterprise identity management platform on **Ory Hydra**. Thermis registers and governs OAuth 2.0 / OpenID Connect applications, federates with Microsoft Entra ID, Azure AD B2C, Entra External ID and any OpenID Provider, and provides a centralized login and consent experience. Hydra issues every token; Thermis does not implement OAuth or OIDC itself.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/thermis-architecture-dark.png">
  <img alt="Thermis architecture: users and client apps sign in through Ory Hydra and the Thermis login app, which routes by e-mail domain to Microsoft Entra ID or Azure AD B2C" src="docs/images/thermis-architecture.png">
</picture>

User data stays in Microsoft Entra ID / Azure AD B2C. Thermis routes each sign-in by e-mail domain and issues the tokens; client apps only trust Thermis. See [SETUP-LOCAL.md](SETUP-LOCAL.md) for the full flow.

| Document | Contents |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Component diagram, capability classification (Hydra vs Thermis), flows, consistency model, Hydra limitations |
| [docs/database.md](docs/database.md) | Data ownership and the ERD (generated from the Prisma schema) |
| [docs/api.md](docs/api.md) | REST API specification, permissions, profile rules |
| [docs/security-checklist.md](docs/security-checklist.md) | Security controls and where they live |
| [docs/roadmap.md](docs/roadmap.md) | Phase status and next increments |
| [SETUP-LOCAL.md](SETUP-LOCAL.md) | Local setup, env per project, Azure AD / B2C, e-mail-first sign-in, SSO test with the dummy-dashboard apps (Bahasa Indonesia) |

## Project structure

Yarn 4 workspaces monorepo (backend and frontend in one repository, one lockfile):

| Workspace | Side | Stack | Port |
|---|---|---|---|
| `apps/backend-api` (`@thermis/api`) | Backend | Express 5, Prisma 7, Hydra Admin SDK | 4000 / 4001 |
| `apps/backend-auth` (`@thermis/auth`) | Backend (server-rendered login pages) | Express, openid-client | 3001 |
| `apps/frontend-portal` (`@thermis/portal`) | Frontend | Next.js 16, Tailwind 4, shadcn/ui | 3000 |
| `packages/shared` | Shared (FE + BE) | Zod schemas, DTO types | — |
| `packages/server-kit` | Shared (BE) | SSRF-safe fetch, OIDC metadata checks | — |
| `tools/mock-idp` | Dev only | oidc-provider | 5556 |

Run a script in one workspace with `yarn workspace <name> <script>`; `yarn typecheck`, `yarn test`, `yarn build` and `yarn lint` run across all of them.

```
apps/
  backend-api/      BE · Management API (Express 5, Prisma 7, Hydra Admin SDK)
    prisma/       schema.prisma, migrations
    src/
      hydra/        HydraAdmin adapter (only module that talks to Hydra admin), client mapper
      modules/      applications, identity-providers, catalog, security, dashboard, audit, admins, auth, reconciliation
      internal/     private listener: login-app support + Hydra token hook
      security/     vault (AES-GCM), redaction, scrypt
      http/         sessions, CSRF, RBAC, validation, errors
      scripts/      seed (idempotent bootstrap), reconcile CLI
    test/         unit + live-Hydra integration tests
  backend-auth/     BE · Login & consent app (Express, server-rendered, openid-client)
  frontend-portal/  FE · Admin portal (Next.js 16, Tailwind 4, shadcn/ui, TanStack Query, RHF + Zod)
packages/
  shared/       Zod schemas, application profiles, redirect-URI rules, DTO types (UI + API)
  server-kit/   SSRF-safe fetch, OIDC metadata validation and connection checks
tools/
  mock-idp/     DEV ONLY upstream OpenID Provider (panva/oidc-provider) for federation tests
infra/
  hydra/        hydra.yml
  docker/       Dockerfiles, docker-compose.yml
  nginx/        Nginx reverse proxy for staging (TLS, routing to portal, login app, gateway)
  observability/ Loki, Alloy (docker-compose profile "observability"), Grafana dashboards and alert rules to import
scripts/        local setup, native Hydra runner, E2E scripts, ERD generator
docs/
```

## Run locally (native, no Docker)

This is how the platform was developed and verified. It needs Node 22+, pnpm, and PostgreSQL. The scripts assume port 5432; set `PGPORT` to change it.

```bash
yarn install
```

```bash
createdb -p 5432 thermis && createdb -p 5432 thermis_hydra
```

Generate local secrets into gitignored `.env` files:

```bash
./scripts/setup-local.sh
```

Download Ory Hydra v26.2.0 for your platform from the [releases page](https://github.com/ory/hydra/releases/tag/v26.2.0) into `.tools/hydra` and verify it against `checksums.txt`. Then start it (it migrates and serves 4446 public, 4445 admin on 127.0.0.1):

```bash
./scripts/hydra-local.sh
```

Clients reach Hydra through the OIDC gateway on 4444 (the issuer URL), which serves the `/connect/*` endpoint paths and `/connect/introspect`; see [docs/architecture.md](docs/architecture.md#oidc-gateway-connect-endpoints). Start it in its own terminal:

```bash
yarn dev:gateway
```

Optionally put the Azure credentials in `apps/backend-api/.env` (the equivalent of Duende's `appsettings.json` → `Authentication:AAD` / `ADB2C`): `AZURE_AD_TENANT_ID`, `AZURE_AD_CLIENT_ID`, `AZURE_AD_CLIENT_SECRET`, and `AZURE_B2C_TENANT_ID`, `AZURE_B2C_TENANT_NAME`, `AZURE_B2C_POLICY`, `AZURE_B2C_CLIENT_ID`, `AZURE_B2C_CLIENT_SECRET` (full list in `apps/backend-api/.env.example`). The seed turns them into the `astra-ad` / `astra-b2c` identity providers, with the secrets encrypted in the database. Leave them empty to configure providers in the portal instead.

Prepare the database, seed it, and start the services. Each `dev` command runs in its own terminal. Re-run the seed whenever the Azure values change.

```bash
yarn workspace @thermis/api prisma migrate deploy && yarn workspace @thermis/api prisma generate && yarn workspace @thermis/api seed
```

```bash
yarn dev:api
```

```bash
yarn dev:auth
```

```bash
yarn dev:portal
```

Open http://localhost:3000 and sign in as `admin@thermis.local`. The password is `BOOTSTRAP_ADMIN_PASSWORD` in `apps/backend-api/.env`.

| Port | Service |
|---|---|
| 3000 | Portal |
| 3001 | Login & consent app |
| 4000 | Management API (portal proxies `/api`) |
| 4001 | Internal API (127.0.0.1) |
| 4444 | OIDC gateway (issuer URL, `/connect/*`) |
| 4445 / 4446 | Hydra admin / public (internal) |
| 5556 | Mock upstream IdP (optional) |

## Run with Docker Compose

Fill in `infra/docker/.env` first:

```bash
cp infra/docker/.env.example infra/docker/.env
```

```bash
docker compose -f infra/docker/docker-compose.yml --env-file infra/docker/.env up --build
```

## Tests

Unit tests for shared rules, the SSRF guard, the vault, redaction and the login-app helpers:

```bash
yarn test
```

The live integration suite needs the local stack running (Hydra + API on 4001 for the token hook):

```bash
RUN_INTEGRATION=1 yarn workspace @thermis/api vitest run test/integration
```

End-to-end admin sign-in through Hydra and the login app:

```bash
python3 -I scripts/e2e/admin_login.py
```

End-to-end federation. Start the mock IdP first, then run the script:

```bash
(set -a; . ./.env.local-mock-idp; set +a; node tools/mock-idp/server.mjs)
```

```bash
python3 -I scripts/e2e/federation.py
```

`.env.local-mock-idp` holds `MOCK_IDP_CLIENT_SECRET=<random>`.
