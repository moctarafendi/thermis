#!/usr/bin/env bash
# Checks offline that infra/<name>/source is exactly the upstream copy recorded by <name>-update.sh:
# the same files (no extra, none missing), the same bytes, and inside a git repository the same
# executable bits in the index. Shared by redis-verify.sh and hydra-verify.sh (call those).
#
#   bash scripts/vendor/vendor-verify.sh <redis|hydra>              offline
#   bash scripts/vendor/vendor-verify.sh <redis|hydra> --upstream   also re-import the version recorded in
#                                                    <name>.lock and check that <name>.sha256sums /
#                                                    <name>.executables are exactly upstream's (needs network)
#
# Prints "OK: <n> files match <name>-<version>" (exit 0), or one line per problem prefixed
# changed:, missing:, extra: (also any entry that is not a regular file, e.g. a symlink), untracked:
# (not in the git index, so a commit would lose it), mode: or upstream: (exit 1). Outside git the
# untracked and mode checks are skipped. Without --upstream the check proves source/ == the recorded
# lists; --upstream proves the lists == upstream (CI runs both).
# Env: <NAME>_VENDOR_DIR, i.e. REDIS_VENDOR_DIR / HYDRA_VENDOR_DIR (default <repo>/infra/<name>).
set -uo pipefail
name=${1:-}
case "$name" in
  redis | hydra) ;;
  *) echo "usage: vendor-verify.sh <redis|hydra> [--upstream]" >&2; exit 2 ;;
esac
upstream=no
[ "${2:-}" = "--upstream" ] && upstream=yes

here=$(cd "$(dirname "$0")" && pwd)
dir_var="$(echo "$name" | tr '[:lower:]' '[:upper:]')_VENDOR_DIR"
vendor_dir=${!dir_var:-$(cd "$here/../.." && pwd)/infra/$name}
lock="$name.lock" sums="$name.sha256sums" exes="$name.executables"
for f in source "$lock" "$sums" "$exes"; do
  [ -e "$vendor_dir/$f" ] || { echo "missing: $vendor_dir/$f (run $name-update.sh first)"; exit 1; }
done
cd "$vendor_dir" || exit 1
version=$(sed -n 's/^version=//p' "$lock")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Files present vs files recorded (sha256sum lines are "<64 hex>  <path>").
(cd source && find . -type f | sed 's#^\./##' | LC_ALL=C sort) > "$tmp/actual"
cut -c67- "$sums" | LC_ALL=C sort > "$tmp/expected"
LC_ALL=C comm -13 "$tmp/expected" "$tmp/actual" | sed 's/^/extra: /' > "$tmp/problems"
# Symlinks and other non-regular entries are never part of the upstream copy (a link could change
# the build without changing any recorded file, e.g. Redis' src/.make-settings).
(cd source && find . ! -type d ! -type f | sed 's#^\./##' | LC_ALL=C sort) | sed 's/^/extra: /; s/$/ (not a regular file)/' >> "$tmp/problems"
LC_ALL=C comm -23 "$tmp/expected" "$tmp/actual" > "$tmp/missing"
sed 's/^/missing: /' "$tmp/missing" >> "$tmp/problems"

# Content of the files that are there.
# (FILENAME, not NR == FNR: the first file may be empty.)
awk -v first="$tmp/missing" 'FILENAME == first { gone[$0] = 1; next } !(substr($0, 67) in gone)' "$tmp/missing" "$sums" > "$tmp/present.sums"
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
  awk -F '\t' -v exes="$exes" 'FILENAME == exes { exe[$0] = 1; next }
       ($2 in exe) && $1 != "100755" { print "mode: " $2 }
       !($2 in exe) && $1 == "100755" { print "mode: " $2 }' "$exes" "$tmp/index" >> "$tmp/problems"
else
  echo "mode check skipped (no git)"
fi

# The recorded lists against upstream itself, re-imported with the pin from the lock file
# (Redis: version and published hash; Hydra: version and tag commit).
if [ "$upstream" = yes ]; then
  case "$name" in
    redis) pin=$(sed -n 's/^sha256=//p' "$lock") ;;
    hydra) pin=$(sed -n 's/^commit=//p' "$lock") ;;
  esac
  # Hydra: `go mod vendor` again with the Go image the copy was made with (hydra.lock go_image=).
  extra=()
  [ "$name" = hydra ] && extra=("HYDRA_GO_IMAGE=$(sed -n 's/^go_image=//p' "$lock")")
  if env "$dir_var=$tmp/upstream" "${extra[@]}" bash "$here/$name-update.sh" "$version" "$pin" > "$tmp/upstream.log" 2>&1; then
    {
      LC_ALL=C comm -3 <(LC_ALL=C sort "$sums") <(LC_ALL=C sort "$tmp/upstream/$sums") | sed 's/^\t//' | cut -c67-
      LC_ALL=C comm -3 "$exes" "$tmp/upstream/$exes" | sed 's/^\t//'
    } | LC_ALL=C sort -u | sed 's/^/upstream: /' >> "$tmp/problems"
  else
    sed 's/^/upstream: /' "$tmp/upstream.log" >> "$tmp/problems"
  fi
fi

if [ -s "$tmp/problems" ]; then
  cat "$tmp/problems"
  echo "$name-verify: $(wc -l < "$tmp/problems") problem(s) in $vendor_dir/source ($name-$version)"
  exit 1
fi
if [ "$upstream" = yes ]; then
  echo "OK: $(wc -l < "$tmp/actual") files match $name-$version (checked against the official release)"
else
  echo "OK: $(wc -l < "$tmp/actual") files match $name-$version"
fi
