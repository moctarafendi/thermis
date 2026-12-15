#!/usr/bin/env bash
# Checks offline that infra/redis/source is exactly the release recorded by redis-update.sh:
# the same files (no extra, none missing), the same bytes, and inside a git repository the same
# executable bits in the index. Used by CI and by the Redis image build.
#
#   bash scripts/vendor/redis-verify.sh              offline
#   bash scripts/vendor/redis-verify.sh --upstream   also download the release recorded in redis.lock
#                                                    and check that redis.sha256sums / redis.executables
#                                                    are exactly the official tarball's (needs network)
#
# Prints "OK: <n> files match redis-<version>" (exit 0), or one line per problem prefixed
# changed:, missing:, extra: (also any entry that is not a regular file, e.g. a symlink), untracked:
# (not in the git index, so a commit would lose it), mode: or upstream: (exit 1). Outside git the
# untracked and mode checks are skipped. Without --upstream the check proves source/ == the recorded
# lists; --upstream proves the lists == the official release (CI runs both).
# Env: REDIS_VENDOR_DIR (default <repo>/infra/redis).
set -uo pipefail
upstream=no
[ "${1:-}" = "--upstream" ] && upstream=yes

here=$(cd "$(dirname "$0")" && pwd)
vendor_dir=${REDIS_VENDOR_DIR:-$(cd "$here/../.." && pwd)/infra/redis}
for f in source redis.lock redis.sha256sums redis.executables; do
  [ -e "$vendor_dir/$f" ] || { echo "missing: $vendor_dir/$f (run redis-update.sh first)"; exit 1; }
done
cd "$vendor_dir" || exit 1
version=$(sed -n 's/^version=//p' redis.lock)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Files present vs files recorded (sha256sum lines are "<64 hex>  <path>").
(cd source && find . -type f | sed 's#^\./##' | LC_ALL=C sort) > "$tmp/actual"
cut -c67- redis.sha256sums | LC_ALL=C sort > "$tmp/expected"
LC_ALL=C comm -13 "$tmp/expected" "$tmp/actual" | sed 's/^/extra: /' > "$tmp/problems"
# Symlinks and other non-regular entries are never part of the release (src/Makefile includes
# .make-settings: a link there would change the build without changing any recorded file).
(cd source && find . ! -type d ! -type f | sed 's#^\./##' | LC_ALL=C sort) | sed 's/^/extra: /; s/$/ (not a regular file)/' >> "$tmp/problems"
LC_ALL=C comm -23 "$tmp/expected" "$tmp/actual" > "$tmp/missing"
sed 's/^/missing: /' "$tmp/missing" >> "$tmp/problems"

# Content of the files that are there.
# (FILENAME, not NR == FNR: the first file may be empty.)
awk -v first="$tmp/missing" 'FILENAME == first { gone[$0] = 1; next } !(substr($0, 67) in gone)' "$tmp/missing" redis.sha256sums > "$tmp/present.sums"
# Recomputed and compared line by line rather than with `sha256sum -c --quiet`: BusyBox (the Alpine
# image build) has no --quiet, and a failing check there must not read as "nothing changed".
# Both sides as "<hash>  <path>": a "<hash> *<path>" line (binary-mode marker of Git Bash) is the same.
canonical() { sed 's/^\([0-9a-f]\{64\}\) [ *]/\1  /' | LC_ALL=C sort; }
cut -c67- "$tmp/present.sums" | (cd source && tr '\n' '\0' | xargs -0 -r sha256sum) | canonical > "$tmp/now.sums"
canonical < "$tmp/present.sums" > "$tmp/recorded.sums"
LC_ALL=C comm -23 "$tmp/recorded.sums" "$tmp/now.sums" | cut -c67- | sed 's/^/changed: /' >> "$tmp/problems"
# Every present file must have been hashed: a tool that fails quietly must not read as "unchanged".
if [ "$(wc -l < "$tmp/now.sums")" -ne "$(wc -l < "$tmp/present.sums")" ]; then
  echo "changed: hash pass incomplete ($(wc -l < "$tmp/now.sums") of $(wc -l < "$tmp/present.sums") files hashed)" >> "$tmp/problems"
fi

# Executable bits as git will check them out (the filesystem cannot be trusted on Windows).
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git ls-files -s -- source | awk -F '\t' -v OFS='\t' '{ split($1, m, " "); sub(/^source\//, "", $2); print m[1], $2 }' > "$tmp/index"
  cut -f2 "$tmp/index" | LC_ALL=C sort > "$tmp/indexed"
  LC_ALL=C comm -23 "$tmp/expected" "$tmp/indexed" | sed 's/^/untracked: /' >> "$tmp/problems"
  awk -F '\t' 'FILENAME == "redis.executables" { exe[$0] = 1; next }
       ($2 in exe) && $1 != "100755" { print "mode: " $2 }
       !($2 in exe) && $1 == "100755" { print "mode: " $2 }' redis.executables "$tmp/index" >> "$tmp/problems"
else
  echo "mode check skipped (no git)"
fi

# The recorded lists against the official release itself (redis.lock: version and published hash).
if [ "$upstream" = yes ]; then
  sha=$(sed -n 's/^sha256=//p' redis.lock)
  if REDIS_VENDOR_DIR="$tmp/upstream" bash "$here/redis-update.sh" "$version" "$sha" > "$tmp/upstream.log" 2>&1; then
    {
      LC_ALL=C comm -3 <(LC_ALL=C sort redis.sha256sums) <(LC_ALL=C sort "$tmp/upstream/redis.sha256sums") | sed 's/^\t//' | cut -c67-
      LC_ALL=C comm -3 redis.executables "$tmp/upstream/redis.executables" | sed 's/^\t//'
    } | LC_ALL=C sort -u | sed 's/^/upstream: /' >> "$tmp/problems"
  else
    sed 's/^/upstream: /' "$tmp/upstream.log" >> "$tmp/problems"
  fi
fi

if [ -s "$tmp/problems" ]; then
  cat "$tmp/problems"
  echo "redis-verify: $(wc -l < "$tmp/problems") problem(s) in $vendor_dir/source (redis-$version)"
  exit 1
fi
if [ "$upstream" = yes ]; then
  echo "OK: $(wc -l < "$tmp/actual") files match redis-$version (checked against the official release)"
else
  echo "OK: $(wc -l < "$tmp/actual") files match redis-$version"
fi
