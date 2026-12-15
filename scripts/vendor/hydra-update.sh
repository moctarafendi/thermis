#!/usr/bin/env bash
# Replaces infra/hydra/source with Ory Hydra's source at a release tag plus the Go modules it needs
# (`go mod vendor`), and records it. Ory publishes no checksum for the source, so the tag's commit is
# the anchor: GitHub writes it into the header of the tag archive, and the archive is refused unless
# that commit is the one given here.
#
#   bash scripts/vendor/hydra-update.sh <version> <commit>
#
# <version> like 26.2.0; <commit> is the full commit id the tag v<version> points to on GitHub
# (an annotated tag: the commit of the tag object). On any failure infra/hydra is left as it was.
# On success it writes:
#   source/             the tag's files (without the top-level hydra-<version>/ folder) + vendor/
#   hydra.lock          version, commit, url, archive_sha256 (informational), go_image, date
#   hydra.sha256sums    SHA-256 of every file in source/ (paths relative to source/, sorted)
#   hydra.executables   files that are executable in the tag (sorted)
# Inside a git repository it stages source/ and sets the executable bits in the index, so they
# survive a commit from Windows (core.filemode=false).
#
# `go mod vendor` runs in a Go container; the source goes in and vendor/ comes out as tar streams on
# stdin/stdout (no bind mount). Every module is checked against go.sum by Go itself. Proxy settings
# (company proxy) are passed on when set: GOPROXY GOSUMDB GONOSUMDB GOPRIVATE HTTP_PROXY HTTPS_PROXY
# NO_PROXY and their lowercase forms; without them Go uses proxy.golang.org. Each one is also named in
# WSLENV, so it crosses from Git Bash into WSL with HYDRA_DOCKER="wsl -e docker".
#
# Env: HYDRA_DOWNLOAD_BASE (default https://github.com/ory/hydra/archive/refs/tags),
#      HYDRA_VENDOR_DIR    (default <repo>/infra/hydra),
#      HYDRA_GO_IMAGE      (default golang:1.26.12-alpine3.25; the image the Dockerfile builds with),
#      HYDRA_DOCKER        (default docker; e.g. "wsl -e docker" from Git Bash),
#      HYDRA_GO_VENDOR     (tests only: an executable called with <srcdir> that creates <srcdir>/vendor
#                           instead of the container).
set -euo pipefail

die() { echo "hydra-update: $*" >&2; exit 1; }

[ $# -eq 2 ] || die "usage: hydra-update.sh <version> <commit>"
version=$1
commit=$2
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version must look like 26.2.0 (got '$version')"
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "commit must be 40 lowercase hex characters"

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=scripts/vendor/vendor-lib.sh
. "$here/vendor-lib.sh"
vendor_dir=${HYDRA_VENDOR_DIR:-$(cd "$here/../.." && pwd)/infra/hydra}
vendor_require_longpaths "$vendor_dir" || exit 1
base=${HYDRA_DOWNLOAD_BASE:-https://github.com/ory/hydra/archive/refs/tags}
go_image=${HYDRA_GO_IMAGE:-golang:1.26.12-alpine3.25}
url="$base/v$version.tar.gz"
top="hydra-$version"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# 1. Download; the commit in the archive header must be the tag's.
curl -fsSL -o "$tmp/tag.tar.gz" "$url" || die "download failed: $url"
archived=$(gzip -dc "$tmp/tag.tar.gz" | git get-tar-commit-id) || true
[ -n "$archived" ] || die "no commit id in the archive header of $url (not a git archive of the tag)"
[ "$archived" = "$commit" ] || die "commit mismatch for $url: expected $commit, the archive has $archived"
archive_sha=$(sha256sum "$tmp/tag.tar.gz" | cut -c1-64)

# 2. Every entry must sit under hydra-<version>/ (pax_global_header: the commit id record of git
#    archive, listed as an entry by some tar implementations).
tar -tzf "$tmp/tag.tar.gz" | grep -v '^pax_global_header$' > "$tmp/entries"
if grep -qv "^$top/" "$tmp/entries"; then die "unexpected layout: not everything is under $top/"; fi

# 3. Executable files, read from the archive itself (a Windows filesystem cannot be trusted for this).
tar -tvzf "$tmp/tag.tar.gz" \
  | awk '$1 ~ /^-..x/ { $1 = $2 = $3 = $4 = $5 = ""; sub(/^ +/, ""); print }' \
  | sed "s#^$top/##" | LC_ALL=C sort > "$tmp/executables"

# 4. Extract, then add vendor/.
mkdir "$tmp/x"
tar -xzf "$tmp/tag.tar.gz" -C "$tmp/x" --no-same-owner
src="$tmp/x/$top"
[ -d "$src" ] || die "the archive has no $top/ folder"
[ ! -e "$src/vendor" ] || die "the tag already has a vendor/ folder"
if [ -n "${HYDRA_GO_VENDOR:-}" ]; then
  "$HYDRA_GO_VENDOR" "$src" || die "go mod vendor failed"
else
  envs=()
  for v in GOPROXY GOSUMDB GONOSUMDB GOPRIVATE HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy; do
    if [ -n "${!v:-}" ]; then
      envs+=(-e "$v")
      # docker reads the value from its own environment; through wsl.exe only WSLENV names cross over.
      export WSLENV="${WSLENV:+$WSLENV:}$v"
    fi
  done
  # --network host: in WSL behind the company VPN the default bridge network stalls (MTU).
  # shellcheck disable=SC2086 # HYDRA_DOCKER may be a command with arguments ("wsl -e docker")
  tar -C "$src" -cf - . \
    | ${HYDRA_DOCKER:-docker} run --rm -i --network host "${envs[@]}" -e GOTOOLCHAIN=local -e GOFLAGS=-modcacherw \
        "$go_image" sh -c 'mkdir /src && tar -x -C /src && cd /src && go mod vendor >&2 && tar -cf - vendor' \
    | tar -x -C "$src" || die "go mod vendor failed (image $go_image)"
fi
[ -f "$src/vendor/modules.txt" ] || die "go mod vendor produced no vendor/modules.txt"

# 5. Record the checksums. Canonical "<hash>  <path>" lines: Git Bash's sha256sum writes "<hash> *<path>".
(cd "$src" && find . -type f | sed 's#^\./##' | LC_ALL=C sort | tr '\n' '\0' | xargs -0 sha256sum) \
  | sed 's/^\([0-9a-f]\{64\}\) [ *]/\1  /' > "$tmp/sha256sums"
{
  echo "version=$version"
  echo "commit=$commit"
  echo "url=$url"
  echo "archive_sha256=$archive_sha"
  echo "go_image=$go_image"
  echo "date=$(date -u +%Y-%m-%d)"
} > "$tmp/lock"

# 6. Only now touch the vendor directory: stage next to it, then swap.
mkdir -p "$vendor_dir"
rm -rf "$vendor_dir/source.new" "$vendor_dir/source.old"
mv "$src" "$vendor_dir/source.new"
[ -d "$vendor_dir/source" ] && mv "$vendor_dir/source" "$vendor_dir/source.old"
mv "$vendor_dir/source.new" "$vendor_dir/source"
rm -rf "$vendor_dir/source.old"
cp "$tmp/lock" "$vendor_dir/hydra.lock"
cp "$tmp/sha256sums" "$vendor_dir/hydra.sha256sums"
cp "$tmp/executables" "$vendor_dir/hydra.executables"

# 7. In a git repository: stage it with the executable bits from the tag. --force: the tag carries
#    its own .gitignore files, and the host repository ignores patterns of its own; every file is kept.
if git -C "$vendor_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git -C "$vendor_dir" add -A --force source hydra.lock hydra.sha256sums hydra.executables
  if [ -s "$vendor_dir/hydra.executables" ]; then
    sed 's#^#source/#' "$vendor_dir/hydra.executables" | tr '\n' '\0' \
      | (cd "$vendor_dir" && xargs -0 git update-index --chmod=+x --)
  fi
  # With core.filemode=false git keeps an existing entry's mode: clear x on everything else.
  cut -c67- "$vendor_dir/hydra.sha256sums" | LC_ALL=C sort > "$tmp/all"
  LC_ALL=C comm -23 "$tmp/all" "$vendor_dir/hydra.executables" | sed 's#^#source/#' | tr '\n' '\0' \
    | (cd "$vendor_dir" && xargs -0 -r git update-index --chmod=-x --)
fi

# 8. The import is only done when the result verifies.
if ! result=$(HYDRA_VENDOR_DIR="$vendor_dir" bash "$here/hydra-verify.sh" 2>&1); then
  echo "$result" >&2
  die "the imported tree does not verify"
fi

echo "hydra-update: $top @ ${commit:0:12} in $vendor_dir ($(wc -l < "$vendor_dir/hydra.sha256sums") files, $(wc -l < "$vendor_dir/hydra.executables") executable)"
