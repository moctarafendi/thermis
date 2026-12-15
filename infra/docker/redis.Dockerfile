# syntax=docker/dockerfile:1
# Redis for Thermis, built from the official release source in infra/redis/source (see
# infra/redis/README.md), not pulled from Docker Hub. Built by docker-compose (service redis); by hand,
# from the repository root:
#   docker build -f infra/docker/redis.Dockerfile -t thermis-redis:local .
#
# The source is verified against infra/redis/redis.sha256sums before it is compiled, and compiled
# without network access: only the base image and the Alpine packages come from outside.
# No modules (BUILD_WITH_MODULES unset) and no TLS; only redis-server and redis-cli are shipped.

# Base image, e.g. the Harbor mirror of alpine:3.22 (docker-compose: REDIS_BASE_IMAGE).
ARG BASE_IMAGE=alpine:3.22

FROM ${BASE_IMAGE} AS build
RUN apk add --no-cache build-base linux-headers bash
COPY infra/redis /build/redis
COPY scripts/vendor/redis-verify.sh scripts/vendor/vendor-verify.sh /build/
# Verify first: a source that differs from the release (one byte is enough) stops the build. The
# executable bits come from the release list, because a build context from Windows may lack them.
RUN --network=none REDIS_VENDOR_DIR=/build/redis bash /build/redis-verify.sh \
 && cd /build/redis/source && xargs chmod +x < ../redis.executables \
 && make -j"$(nproc)" BUILD_TLS=no

FROM ${BASE_IMAGE}
# libstdc++: redis-server links it (deps/fast_float is C++).
RUN apk add --no-cache tini libstdc++ \
 && addgroup -S -g 1000 redis \
 && adduser -S -D -H -u 999 -G redis -s /sbin/nologin redis \
 && mkdir /data && chown redis:redis /data
COPY --from=build /build/redis/source/src/redis-server /build/redis/source/src/redis-cli /usr/local/bin/
WORKDIR /data
USER redis
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["redis-server"]
