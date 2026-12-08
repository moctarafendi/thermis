# Thermis SAML bridge (tools/saml-bridge): SAML 2.0 IdP for SAML-only applications, backed by Thermis
# OIDC. Pure JavaScript + WebAssembly dependencies (samlify, libxml2-wasm): no native build tools.
# Build from the repository root:
#   docker build -f infra/docker/saml-bridge.Dockerfile -t thermis/saml-bridge .
FROM node:24.14-alpine AS base

ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY

RUN apk add --no-cache tini
WORKDIR /repo
ENV YARN="node /repo/.yarn/releases/yarn-4.9.2.cjs"

FROM base AS deps
COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn/releases .yarn/releases
# Every workspace manifest with dependencies, so the lockfile resolves exactly as in development.
COPY apps/backend-api/package.json apps/backend-api/
COPY apps/backend-auth/package.json apps/backend-auth/
COPY apps/frontend-portal/package.json apps/frontend-portal/
COPY packages/shared/package.json packages/shared/
COPY packages/server-kit/package.json packages/server-kit/
COPY tools/mock-idp/package.json tools/mock-idp/
COPY tools/saml-bridge/package.json tools/saml-bridge/
RUN $YARN workspaces focus @thermis/saml-bridge --production

FROM base AS runtime
ENV NODE_ENV=production PORT=4600 HOST=0.0.0.0
WORKDIR /app
COPY --from=deps --chown=node:node /repo/node_modules ./node_modules
COPY --chown=node:node tools/saml-bridge/package.json tools/saml-bridge/server.mjs ./
COPY --chown=node:node tools/saml-bridge/src ./src
COPY --chown=node:node tools/saml-bridge/schemas ./schemas
USER node
EXPOSE 4600
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:4600/health/live || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.mjs"]
