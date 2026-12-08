# Thermis admin portal (Next.js standalone output). Build from the repository root.
FROM node:24.14-alpine AS base

ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY

WORKDIR /repo
# Yarn 4 is committed in .yarn/releases: no download from repo.yarnpkg.com at build time.
ENV YARN="node /repo/.yarn/releases/yarn-4.9.2.cjs"

FROM base AS build
COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn/releases .yarn/releases
# Every workspace manifest, so the lockfile resolves exactly as in development.
COPY apps/backend-api/package.json apps/backend-api/
COPY apps/backend-auth/package.json apps/backend-auth/
COPY apps/frontend-portal/package.json apps/frontend-portal/
COPY packages/shared/package.json packages/shared/
COPY packages/server-kit/package.json packages/server-kit/
COPY tools/mock-idp/package.json tools/mock-idp/
COPY tools/saml-bridge/package.json tools/saml-bridge/
RUN $YARN workspaces focus @thermis/portal
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/frontend-portal apps/frontend-portal
# THERMIS_API_URL is read by the /api rewrite at build time and at runtime.
ARG THERMIS_API_URL=http://api:4000
ENV THERMIS_API_URL=$THERMIS_API_URL NEXT_TELEMETRY_DISABLED=1
RUN $YARN workspace @thermis/portal build

FROM node:24.14-alpine AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/frontend-portal/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/frontend-portal/.next/static ./apps/frontend-portal/.next/static
COPY --from=build --chown=node:node /repo/apps/frontend-portal/public ./apps/frontend-portal/public
USER node
EXPOSE 3000
CMD ["node", "apps/frontend-portal/server.js"]
