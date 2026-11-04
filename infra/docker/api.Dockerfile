# Thermis management API (Express). Build from the repository root:
#   docker build -f infra/docker/api.Dockerfile -t thermis/api .
FROM node:24.14-alpine AS base
RUN corepack enable && apk add --no-cache tini
WORKDIR /repo

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
COPY packages/server-kit/package.json packages/server-kit/
RUN pnpm install --frozen-lockfile --filter "@thermis/api..."
COPY packages packages
COPY apps/api apps/api
RUN pnpm --filter @thermis/api exec prisma generate \
 && pnpm --filter @thermis/api build \
 && pnpm --filter @thermis/api deploy --prod --legacy /out

FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out/node_modules ./node_modules
COPY --from=build --chown=node:node /out/package.json ./package.json
COPY --from=build --chown=node:node /repo/apps/api/dist ./dist
COPY --from=build --chown=node:node /repo/apps/api/prisma ./prisma
COPY --from=build --chown=node:node /repo/apps/api/prisma.config.ts ./prisma.config.ts
USER node
EXPOSE 4000 4001
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:4000/health/live || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
