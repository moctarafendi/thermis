# syntax=docker/dockerfile:1
# Ory Hydra for Thermis, built from the copy in infra/hydra/source (the tag's source plus vendor/ with
# every Go module; see infra/hydra/README.md), not pulled from Docker Hub. Built by docker-compose
# (service hydra; hydra-migrate and hydra-janitor use the same image); by hand, from the repository root:
#   docker build -f infra/docker/hydra.Dockerfile -t thermis-hydra:local .
#
# The copy is verified against infra/hydra/hydra.sha256sums before it is compiled, and compiled
# without network access (go build uses vendor/ only): only the two base images and the Alpine
# packages come from outside. The result matches oryd/hydra:<version>: SQLite compiled in (DSN=memory
# works), user nonroot 65532, entrypoint hydra, and `hydra version` shows the tag and its commit.

# Go toolchain for the build, e.g. the Harbor mirror (docker-compose: HYDRA_GO_IMAGE). The same image
# ran `go mod vendor` (infra/hydra/hydra.lock, go_image=).
ARG GO_IMAGE=golang:1.26.12-alpine3.25
# Runtime base, e.g. the Harbor mirror of alpine:3.22 (docker-compose: HYDRA_BASE_IMAGE).
ARG BASE_IMAGE=alpine:3.22

FROM ${GO_IMAGE} AS build
# C compiler for CGO (SQLite) and a static link; bash for the verify script.
RUN apk add --no-cache build-base bash
COPY infra/hydra/source /build/hydra/source
COPY infra/hydra/hydra.lock infra/hydra/hydra.sha256sums infra/hydra/hydra.executables /build/hydra/
COPY scripts/vendor/hydra-verify.sh scripts/vendor/vendor-verify.sh scripts/vendor/vendor-lib.sh /build/
# Verify first: a copy that differs from the recorded one (one byte, a missing or extra file is enough)
# stops the build before anything is compiled.
RUN --network=none HYDRA_VENDOR_DIR=/build/hydra bash /build/hydra-verify.sh \
 && cd /build/hydra/source \
 && version=$(sed -n 's/^version=//p' ../hydra.lock) \
 && commit=$(sed -n 's/^commit=//p' ../hydra.lock) \
 && date=$(sed -n 's/^date=//p' ../hydra.lock) \
 && cfg=github.com/ory/hydra/v2/driver/config \
 && CGO_ENABLED=1 GOTOOLCHAIN=local GOFLAGS=-mod=vendor go build -trimpath \
      -tags sqlite,sqlite_omit_load_extension \
      -ldflags "-s -w -extldflags=-static -X $cfg.Version=v$version -X $cfg.Commit=$commit -X $cfg.Date=${date}T00:00:00Z" \
      -o /build/hydra-bin .

FROM ${BASE_IMAGE}
# Same user as the official image (distroless "nonroot"); /bin/sh stays (hydra-janitor uses it).
RUN apk add --no-cache ca-certificates \
 && addgroup -S -g 65532 nonroot \
 && adduser -S -D -u 65532 -G nonroot -h /home/nonroot -s /sbin/nologin -g "nonroot User" nonroot
COPY --from=build /build/hydra-bin /usr/bin/hydra
USER nonroot
EXPOSE 4444 4445
ENTRYPOINT ["hydra"]
CMD ["serve", "all"]
