# Thermis admin portal (Next.js standalone output). Build from the repository root.
FROM node:24.14-alpine AS base
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/portal/package.json apps/portal/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile --filter "@thermis/portal..."
COPY packages/shared packages/shared
COPY apps/portal apps/portal
# THERMIS_API_URL is read by the /api rewrite at build time and at runtime.
ARG THERMIS_API_URL=http://api:4000
ENV THERMIS_API_URL=$THERMIS_API_URL NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @thermis/portal build

FROM node:24.14-alpine AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/portal/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/portal/.next/static ./apps/portal/.next/static
COPY --from=build --chown=node:node /repo/apps/portal/public ./apps/portal/public
USER node
EXPOSE 3000
CMD ["node", "apps/portal/server.js"]
