# Thermis login & consent app. Build from the repository root.
FROM node:24.14-alpine AS base
RUN apk add --no-cache tini
WORKDIR /repo
# Yarn 4 is committed in .yarn/releases: no download from repo.yarnpkg.com at build time.
ENV YARN="node /repo/.yarn/releases/yarn-4.9.2.cjs"

FROM base AS manifests
COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn/releases .yarn/releases
# Every workspace manifest, so the lockfile resolves exactly as in development.
COPY apps/api/package.json apps/api/
COPY apps/auth/package.json apps/auth/
COPY apps/portal/package.json apps/portal/
COPY packages/shared/package.json packages/shared/
COPY packages/server-kit/package.json packages/server-kit/
COPY tools/mock-idp/package.json tools/mock-idp/

FROM manifests AS build
RUN $YARN workspaces focus @thermis/auth
COPY packages packages
COPY apps/auth apps/auth
RUN $YARN workspace @thermis/auth build

FROM manifests AS deps
RUN $YARN workspaces focus @thermis/auth --production

FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps --chown=node:node /repo/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/apps/auth/package.json ./package.json
COPY --from=build --chown=node:node /repo/apps/auth/dist ./dist
COPY --from=build --chown=node:node /repo/apps/auth/public ./public
USER node
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:3001/health/live || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
