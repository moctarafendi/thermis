#!/usr/bin/env bash
# Replaces infra/redis/source with an official Redis release, byte for byte, and records it.
#
#   bash scripts/vendor/redis-update.sh <version> <sha256>
#
# <sha256> is the hash Redis publishes for redis-<version>.tar.gz in
# https://github.com/redis/redis-hashes (README). The script refuses a tarball with another hash or
# an unexpected layout and then leaves infra/redis untouched. On success it writes:
#   source/             the release as is (without its top-level redis-<version>/ folder)
#   redis.lock          version, url, sha256, date
#   redis.sha256sums    SHA-256 of every file in source/ (paths relative to source/, sorted)
#   redis.executables   files that are executable in the release (sorted)
# Inside a git repository it stages source/ and sets the executable bits in the index, so they
# survive a commit from Windows (core.filemode=false).
#
# Env: REDIS_DOWNLOAD_BASE (default https://download.redis.io/releases),
#      REDIS_VENDOR_DIR    (default <repo>/infra/redis).
set -euo pipefail

die() { echo "redis-update: $*" >&2; exit 1; }

[ $# -eq 2 ] || die "usage: redis-update.sh <version> <sha256>"
version=$1
expected=$2
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version must look like 8.2.13 (got '$version')"
[[ $expected =~ ^[0-9a-f]{64}$ ]] || die "sha256 must be 64 lowercase hex characters"

here=$(cd "$(dirname "$0")" && pwd)
vendor_dir=${REDIS_VENDOR_DIR:-$(cd "$here/../.." && pwd)/infra/redis}
base=${REDIS_DOWNLOAD_BASE:-https://download.redis.io/releases}
url="$base/redis-$version.tar.gz"
top="redis-$version"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# 1. Download and check the hash before anything is extracted.
curl -fsSL -o "$tmp/release.tar.gz" "$url" || die "download failed: $url"
actual=$(sha256sum "$tmp/release.tar.gz" | cut -c1-64)
[ "$actual" = "$expected" ] || die "SHA-256 mismatch for $url: expected $expected, got $actual"

# 2. Every entry must sit under redis-<version>/.
tar -tzf "$tmp/release.tar.gz" > "$tmp/entries"
if grep -qv "^$top/" "$tmp/entries"; then die "unexpected layout: not everything is under $top/"; fi

# 3. Executable files, read from the archive itself (a Windows filesystem cannot be trusted for this).
tar -tvzf "$tmp/release.tar.gz" \
  | awk '$1 ~ /^-..x/ { $1 = $2 = $3 = $4 = $5 = ""; sub(/^ +/, ""); print }' \
  | sed "s#^$top/##" | LC_ALL=C sort > "$tmp/executables"

# 4. Extract and record the checksums.
mkdir "$tmp/x"
tar -xzf "$tmp/release.tar.gz" -C "$tmp/x" --no-same-owner
[ -d "$tmp/x/$top" ] || die "the archive has no $top/ folder"
# Canonical "<hash>  <path>" lines: Git Bash's sha256sum marks binary mode with "<hash> *<path>".
(cd "$tmp/x/$top" && find . -type f | sed 's#^\./##' | LC_ALL=C sort | tr '\n' '\0' | xargs -0 sha256sum) \
  | sed 's/^\([0-9a-f]\{64\}\) [ *]/\1  /' > "$tmp/sha256sums"
{
  echo "version=$version"
  echo "url=$url"
  echo "sha256=$expected"
  echo "date=$(date -u +%Y-%m-%d)"
} > "$tmp/lock"

# 5. Only now touch the vendor directory: stage next to it, then swap.
mkdir -p "$vendor_dir"
rm -rf "$vendor_dir/source.new" "$vendor_dir/source.old"
mv "$tmp/x/$top" "$vendor_dir/source.new"
[ -d "$vendor_dir/source" ] && mv "$vendor_dir/source" "$vendor_dir/source.old"
mv "$vendor_dir/source.new" "$vendor_dir/source"
rm -rf "$vendor_dir/source.old"
cp "$tmp/lock" "$vendor_dir/redis.lock"
cp "$tmp/sha256sums" "$vendor_dir/redis.sha256sums"
cp "$tmp/executables" "$vendor_dir/redis.executables"

# 6. In a git repository: stage it with the executable bits from the release. --force: the release
#    carries its own .gitignore files (deps/jemalloc/.gitignore ignores configure, which the build
#    needs) and the host repository ignores patterns such as *.log; every released file is kept.
if git -C "$vendor_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git -C "$vendor_dir" add -A --force source redis.lock redis.sha256sums redis.executables
  if [ -s "$vendor_dir/redis.executables" ]; then
    sed 's#^#source/#' "$vendor_dir/redis.executables" | tr '\n' '\0' \
      | (cd "$vendor_dir" && xargs -0 git update-index --chmod=+x --)
  fi
  # With core.filemode=false git keeps an existing entry's mode: clear x on everything else, so a file
  # that stopped being executable in this release does not stay 100755.
  cut -c67- "$vendor_dir/redis.sha256sums" | LC_ALL=C sort > "$tmp/all"
  LC_ALL=C comm -23 "$tmp/all" "$vendor_dir/redis.executables" | sed 's#^#source/#' | tr '\n' '\0' \
    | (cd "$vendor_dir" && xargs -0 -r git update-index --chmod=-x --)
fi

# 7. The import is only done when the result verifies.
if ! result=$(REDIS_VENDOR_DIR="$vendor_dir" bash "$here/redis-verify.sh" 2>&1); then
  echo "$result" >&2
  die "the imported tree does not verify"
fi

echo "redis-update: $top in $vendor_dir ($(wc -l < "$vendor_dir/redis.sha256sums") files, $(wc -l < "$vendor_dir/redis.executables") executable)"
