# Thermis login & consent app. Build from the repository root.
FROM node:24.14-alpine AS base
RUN corepack enable && apk add --no-cache tini
WORKDIR /repo

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/auth/package.json apps/auth/
COPY packages/shared/package.json packages/shared/
COPY packages/server-kit/package.json packages/server-kit/
RUN pnpm install --frozen-lockfile --filter "@thermis/auth..."
COPY packages packages
COPY apps/auth apps/auth
RUN pnpm --filter @thermis/auth build && pnpm --filter @thermis/auth deploy --prod --legacy /out

FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out/node_modules ./node_modules
COPY --from=build --chown=node:node /out/package.json ./package.json
COPY --from=build --chown=node:node /repo/apps/auth/dist ./dist
COPY --from=build --chown=node:node /repo/apps/auth/public ./public
USER node
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:3001/health/live || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
