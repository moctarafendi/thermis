# Thermis admin portal (Next.js standalone output). Build from the repository root.
FROM node:24.14-alpine AS base
WORKDIR /repo
# Yarn 4 is committed in .yarn/releases: no download from repo.yarnpkg.com at build time.
ENV YARN="node /repo/.yarn/releases/yarn-4.9.2.cjs"

FROM base AS build
COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn/releases .yarn/releases
# Every workspace manifest, so the lockfile resolves exactly as in development.
COPY apps/api/package.json apps/api/
COPY apps/auth/package.json apps/auth/
COPY apps/portal/package.json apps/portal/
COPY packages/shared/package.json packages/shared/
COPY packages/server-kit/package.json packages/server-kit/
COPY tools/mock-idp/package.json tools/mock-idp/
RUN $YARN workspaces focus @thermis/portal
COPY packages/shared packages/shared
COPY apps/portal apps/portal
# THERMIS_API_URL is read by the /api rewrite at build time and at runtime.
ARG THERMIS_API_URL=http://api:4000
ENV THERMIS_API_URL=$THERMIS_API_URL NEXT_TELEMETRY_DISABLED=1
RUN $YARN workspace @thermis/portal build

FROM node:24.14-alpine AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/portal/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/portal/.next/static ./apps/portal/.next/static
COPY --from=build --chown=node:node /repo/apps/portal/public ./apps/portal/public
USER node
EXPOSE 3000
CMD ["node", "apps/portal/server.js"]
