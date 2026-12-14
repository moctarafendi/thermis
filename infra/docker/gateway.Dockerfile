# Thermis OIDC gateway (Duende-style /connect/* in front of Hydra). No npm dependencies.
# Built by docker-compose (service gateway); by hand, from the repository root:
#   docker build -f infra/docker/gateway.Dockerfile -t thermis-gateway:local .
FROM node:24.14-alpine

RUN apk add --no-cache tini
WORKDIR /app
COPY tools/oidc-gateway/package.json tools/oidc-gateway/server.mjs ./
COPY tools/oidc-gateway/src ./src

ENV NODE_ENV=production PORT=4444 HOST=0.0.0.0
EXPOSE 4444
USER node
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.mjs"]
