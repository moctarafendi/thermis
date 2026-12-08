# Thermis login & consent app. Build from the repository root.
FROM node:24.14-alpine AS base

ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY

RUN apk add --no-cache tini
WORKDIR /repo
# Yarn 4 is committed in .yarn/releases: no download from repo.yarnpkg.com at build time.
ENV YARN="node /repo/.yarn/releases/yarn-4.9.2.cjs"

FROM base AS manifests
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

FROM manifests AS build
RUN $YARN workspaces focus @thermis/auth
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/backend-auth apps/backend-auth
RUN $YARN workspace @thermis/auth build

FROM manifests AS deps
RUN $YARN workspaces focus @thermis/auth --production

FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps --chown=node:node /repo/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/apps/backend-auth/package.json ./package.json
COPY --from=build --chown=node:node /repo/apps/backend-auth/dist ./dist
COPY --from=build --chown=node:node /repo/apps/backend-auth/public ./public
USER node
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:3001/health/live || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
