#!/usr/bin/env bash
# Tests of redis-update.sh and redis-verify.sh against a fake release tarball served over file://.
# Every case runs in its own throwaway git repository. Runs in Git Bash (Windows) and Linux/WSL.
#
#   bash scripts/vendor/redis-vendor.test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
UPDATE="$HERE/redis-update.sh"
VERIFY="$HERE/redis-verify.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0

# Fake release: redis-9.9.9/{README (644), deps/configure (755), src/a.c (644)}.
mkdir -p "$TMP/rel/redis-9.9.9/deps" "$TMP/rel/redis-9.9.9/src" "$TMP/dl"
printf 'readme\n' > "$TMP/rel/redis-9.9.9/README"
printf '#!/bin/sh\necho configure\n' > "$TMP/rel/redis-9.9.9/deps/configure"
printf 'int main(void) { return 0; }\n' > "$TMP/rel/redis-9.9.9/src/a.c"
# The modes are written into the archive (--mode), so they are right even on a filesystem without an
# x bit (Windows): README and src/a.c 644, deps/configure 755.
tar -C "$TMP/rel" --owner=0 --group=0 --mode=0644 -cf "$TMP/dl/redis-9.9.9.tar" redis-9.9.9/README redis-9.9.9/src/a.c
tar -C "$TMP/rel" --owner=0 --group=0 --mode=0755 -rf "$TMP/dl/redis-9.9.9.tar" redis-9.9.9/deps/configure
gzip -n -f "$TMP/dl/redis-9.9.9.tar"
SHA=$(sha256sum "$TMP/dl/redis-9.9.9.tar.gz" | cut -c1-64)

# Second fake release, like the real one: it carries its own .gitignore files (deps/.gitignore
# ignores the generated-in-upstream "configure"), and it has a file the host repo ignores (*.log).
mkdir -p "$TMP/rel/redis-9.9.7/deps"
printf 'configure\n' > "$TMP/rel/redis-9.9.7/deps/.gitignore"
printf '#!/bin/sh\n' > "$TMP/rel/redis-9.9.7/deps/configure"
printf 'log\n' > "$TMP/rel/redis-9.9.7/test.log"
tar -C "$TMP/rel" --owner=0 --group=0 --mode=0644 -cf "$TMP/dl/redis-9.9.7.tar" redis-9.9.7/deps/.gitignore redis-9.9.7/test.log
tar -C "$TMP/rel" --owner=0 --group=0 --mode=0755 -rf "$TMP/dl/redis-9.9.7.tar" redis-9.9.7/deps/configure
gzip -n -f "$TMP/dl/redis-9.9.7.tar"
SHA7=$(sha256sum "$TMP/dl/redis-9.9.7.tar.gz" | cut -c1-64)

# Third fake release: 9.9.9 again, but configure is no longer executable (an upgrade that drops x).
cp -r "$TMP/rel/redis-9.9.9" "$TMP/rel/redis-9.9.10"
tar -C "$TMP/rel" --owner=0 --group=0 --mode=0644 -czf "$TMP/dl/redis-9.9.10.tar.gz" redis-9.9.10/README redis-9.9.10/deps/configure redis-9.9.10/src/a.c
SHA10=$(sha256sum "$TMP/dl/redis-9.9.10.tar.gz" | cut -c1-64)
if command -v cygpath >/dev/null 2>&1; then BASE="file:///$(cygpath -m "$TMP/dl")"; else BASE="file://$TMP/dl"; fi

# A fresh git repository with the fake release imported; prints its path.
fresh_repo() {
  local repo="$TMP/repo-$1"
  mkdir -p "$repo" && git -C "$repo" init -q && git -C "$repo" config core.filemode false && git -C "$repo" config core.autocrlf false
  echo "$repo"
}
update() { REDIS_DOWNLOAD_BASE="$BASE" REDIS_VENDOR_DIR="$1/infra/redis" bash "$UPDATE" "$2" "$3" >"$TMP/out" 2>&1; }
verify() { REDIS_VENDOR_DIR="$1/infra/redis" bash "$VERIFY" >"$TMP/out" 2>&1; }
snapshot() { (cd "$1/infra/redis" && find . -type f | LC_ALL=C sort | xargs sha256sum) 2>/dev/null; }
check() { if [ "$2" = ok ]; then echo "PASS $1"; pass=$((pass + 1)); else echo "FAIL $1"; sed 's/^/    /' "$TMP/out" 2>/dev/null | head -5; fail=$((fail + 1)); fi; }

test_update_and_verify() {
  local r; r=$(fresh_repo a)
  update "$r" 9.9.9 "$SHA" || return 1
  [ -f "$r/infra/redis/source/deps/configure" ] || return 1
  grep -qx 'version=9.9.9' "$r/infra/redis/redis.lock" || return 1
  [ "$(cat "$r/infra/redis/redis.executables")" = "deps/configure" ] || return 1
  git -C "$r" ls-files -s infra/redis/source/deps/configure | grep -q '^100755 ' || return 1
  # Canonical "<hash>  <path>" lines on every OS (Git Bash's sha256sum writes "<hash> *<path>").
  [ "$(grep -c '^[0-9a-f]\{64\}  [^ *]' "$r/infra/redis/redis.sha256sums")" -eq 3 ] || return 1
  verify "$r" || return 1
  grep -qx 'OK: 3 files match redis-9.9.9' "$TMP/out"
}

test_binary_marker_accepted() {
  local r; r=$(fresh_repo i)
  update "$r" 9.9.9 "$SHA" || return 1
  sed -i 's/^\([0-9a-f]\{64\}\)  /\1 */' "$r/infra/redis/redis.sha256sums"
  verify "$r" || return 1
  grep -qx 'OK: 3 files match redis-9.9.9' "$TMP/out"
}

test_wrong_hash_keeps_tree() {
  local r before; r=$(fresh_repo b)
  update "$r" 9.9.9 "$SHA" || return 1
  before=$(snapshot "$r")
  update "$r" 9.9.9 "0000000000000000000000000000000000000000000000000000000000000000" && return 1
  [ "$(snapshot "$r")" = "$before" ]
}

test_download_failure_keeps_tree() {
  local r before; r=$(fresh_repo c)
  update "$r" 9.9.9 "$SHA" || return 1
  before=$(snapshot "$r")
  update "$r" 9.9.8 "$SHA" && return 1
  [ "$(snapshot "$r")" = "$before" ]
}

test_changed_byte() {
  local r; r=$(fresh_repo d)
  update "$r" 9.9.9 "$SHA" || return 1
  printf 'int main(void) { return 1; }\n' > "$r/infra/redis/source/src/a.c"
  verify "$r"; [ $? -eq 1 ] || return 1
  grep -qx 'changed: src/a.c' "$TMP/out"
}

test_extra_and_missing() {
  local r; r=$(fresh_repo e)
  update "$r" 9.9.9 "$SHA" || return 1
  echo extra > "$r/infra/redis/source/x"
  rm "$r/infra/redis/source/README"
  verify "$r"; [ $? -eq 1 ] || return 1
  grep -qx 'extra: x' "$TMP/out" && grep -qx 'missing: README' "$TMP/out"
}

test_mode_lost_in_index() {
  local r; r=$(fresh_repo f)
  update "$r" 9.9.9 "$SHA" || return 1
  git -C "$r" update-index --chmod=-x infra/redis/source/deps/configure
  verify "$r"; [ $? -eq 1 ] || return 1
  grep -qx 'mode: deps/configure' "$TMP/out"
}

test_ignored_files_still_staged() {
  local r; r=$(fresh_repo g)
  printf '*.log\n' > "$r/.gitignore"
  update "$r" 9.9.7 "$SHA7" || return 1
  git -C "$r" ls-files -s infra/redis/source/deps/configure | grep -q '^100755 ' || return 1
  git -C "$r" ls-files --error-unmatch infra/redis/source/test.log >/dev/null 2>&1 || return 1
  verify "$r" || return 1
  grep -qx 'OK: 3 files match redis-9.9.7' "$TMP/out"
}

test_untracked_reported() {
  local r; r=$(fresh_repo h)
  update "$r" 9.9.9 "$SHA" || return 1
  git -C "$r" rm -q --cached infra/redis/source/src/a.c
  verify "$r"; [ $? -eq 1 ] || return 1
  grep -qx 'untracked: src/a.c' "$TMP/out"
}

test_upgrade_removes_x_bit() {
  local r; r=$(fresh_repo j)
  update "$r" 9.9.9 "$SHA" || return 1
  update "$r" 9.9.10 "$SHA10" || return 1
  git -C "$r" ls-files -s infra/redis/source/deps/configure | grep -q '^100644 ' || return 1
  verify "$r" || return 1
  grep -qx 'OK: 3 files match redis-9.9.10' "$TMP/out"
}

test_upstream_detects_coordinated_edit() {
  local r h; r=$(fresh_repo k)
  update "$r" 9.9.9 "$SHA" || return 1
  # Change a file AND its checksum line: the tree still matches the list, but not the release.
  printf 'int main(void) { return 2; }\n' > "$r/infra/redis/source/src/a.c"
  h=$(sha256sum "$r/infra/redis/source/src/a.c" | cut -c1-64)
  sed -i "s#^[0-9a-f]\{64\}  src/a.c\$#$h  src/a.c#" "$r/infra/redis/redis.sha256sums"
  git -C "$r" add -A --force infra/redis
  verify "$r" || return 1
  REDIS_DOWNLOAD_BASE="$BASE" REDIS_VENDOR_DIR="$r/infra/redis" bash "$VERIFY" --upstream >"$TMP/out" 2>&1; [ $? -eq 1 ] || return 1
  grep -qx 'upstream: src/a.c' "$TMP/out"
}

test_symlink_reported() {
  local r; r=$(fresh_repo l)
  update "$r" 9.9.9 "$SHA" || return 1
  # src/Makefile has `-include .make-settings`: a link there would change the build unseen.
  ln -s a.c "$r/infra/redis/source/src/.make-settings"
  verify "$r"; [ $? -eq 1 ] || return 1
  grep -q '^extra: src/.make-settings' "$TMP/out"
}

test_empty_hash_pass_fails() {
  local r; r=$(fresh_repo m)
  update "$r" 9.9.9 "$SHA" || return 1
  # A hashing tool that silently prints nothing must not read as "nothing changed".
  mkdir -p "$TMP/shim" && printf '#!/bin/sh\nexit 0\n' > "$TMP/shim/sha256sum" && chmod +x "$TMP/shim/sha256sum"
  PATH="$TMP/shim:$PATH" REDIS_VENDOR_DIR="$r/infra/redis" bash "$VERIFY" >"$TMP/out" 2>&1; [ $? -eq 1 ] || return 1
  grep -q '^changed: hash pass incomplete' "$TMP/out"
}

for t in test_upgrade_removes_x_bit test_upstream_detects_coordinated_edit test_symlink_reported test_empty_hash_pass_fails test_ignored_files_still_staged test_untracked_reported test_binary_marker_accepted test_update_and_verify test_wrong_hash_keeps_tree test_download_failure_keeps_tree test_changed_byte test_extra_and_missing test_mode_lost_in_index; do
  if $t; then check "$t" ok; else check "$t" fail; fi
done
echo "Result: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
