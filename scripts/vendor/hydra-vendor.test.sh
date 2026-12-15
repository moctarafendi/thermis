#!/usr/bin/env bash
# Tests of hydra-update.sh and hydra-verify.sh against a fake tag archive made with `git archive`
# (so it carries the commit id in its header, like GitHub's) and served over file://. `go mod vendor`
# is replaced by a fake (HYDRA_GO_VENDOR), except in the case that checks the Docker command line.
# Every case runs in its own throwaway git repository. Runs in Git Bash (Windows), Linux/WSL and Alpine.
#
#   bash scripts/vendor/hydra-vendor.test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
UPDATE="$HERE/hydra-update.sh"
VERIFY="$HERE/hydra-verify.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
gitq() { git -c user.email=t@example.com -c user.name=t -c core.autocrlf=false "$@"; }

# Fake upstream repository, tag v9.9.9:
#   README (644), scripts/run.sh (755), main.go, go.mod, oryx/.gitignore (ignores gen.go), oryx/gen.go
up="$TMP/upstream"
mkdir -p "$up/scripts" "$up/oryx" "$TMP/dl"
gitq init -q "$up" && gitq -C "$up" config core.filemode false
printf 'readme\n' > "$up/README"
printf '#!/bin/sh\necho run\n' > "$up/scripts/run.sh"
printf 'package main\n\nfunc main() {}\n' > "$up/main.go"
printf 'module example.com/hydra\n\ngo 1.26\n' > "$up/go.mod"
printf 'gen.go\n' > "$up/oryx/.gitignore"
printf 'package oryx\n' > "$up/oryx/gen.go"
gitq -C "$up" add README scripts/run.sh main.go go.mod oryx/.gitignore && gitq -C "$up" add -f oryx/gen.go
gitq -C "$up" update-index --chmod=+x scripts/run.sh
gitq -C "$up" commit -qm release && gitq -C "$up" tag -a v9.9.9 -m v9.9.9
COMMIT=$(git -C "$up" rev-parse 'v9.9.9^{commit}')
gitq -C "$up" archive --format=tar.gz --prefix=hydra-9.9.9/ -o "$TMP/dl/v9.9.9.tar.gz" v9.9.9
# The same content packed by plain tar: no commit id in the header.
mkdir -p "$TMP/plain" "$TMP/dl-plain" && tar -xzf "$TMP/dl/v9.9.9.tar.gz" -C "$TMP/plain"
tar -C "$TMP/plain" -czf "$TMP/dl-plain/v9.9.9.tar.gz" hydra-9.9.9
url_of() { if command -v cygpath >/dev/null 2>&1; then echo "file:///$(cygpath -m "$1")"; else echo "file://$1"; fi; }
BASE=$(url_of "$TMP/dl")

# Fake `go mod vendor`: two files under vendor/.
cat > "$TMP/fakevendor" <<'EOF'
#!/bin/sh
mkdir -p "$1/vendor/example.com/lib" || exit 1
printf '# example.com/lib v1.0.0\nexample.com/lib\n' > "$1/vendor/modules.txt"
printf 'package lib\n' > "$1/vendor/example.com/lib/lib.go"
EOF
printf '#!/bin/sh\necho "go: module lookup failed" >&2\nexit 1\n' > "$TMP/failvendor"
chmod +x "$TMP/fakevendor" "$TMP/failvendor"

# A fresh git repository (longpaths on, so the cases also pass on a Windows host); prints its path.
fresh_repo() {
  local repo="$TMP/repo-$1"
  mkdir -p "$repo" && git -C "$repo" init -q && git -C "$repo" config core.filemode false \
    && git -C "$repo" config core.autocrlf false && git -C "$repo" config core.longpaths true
  echo "$repo"
}
update() { HYDRA_DOWNLOAD_BASE="${DL:-$BASE}" HYDRA_GO_VENDOR="${GOV:-$TMP/fakevendor}" HYDRA_VENDOR_DIR="$1/infra/hydra" bash "$UPDATE" "$2" "$3" >"$TMP/out" 2>&1; }
verify() { HYDRA_VENDOR_DIR="$1/infra/hydra" bash "$VERIFY" "${@:2}" >"$TMP/out" 2>&1; }
snapshot() { (cd "$1/infra/hydra" && find . -type f | LC_ALL=C sort | xargs sha256sum) 2>/dev/null; }
check() { if [ "$2" = ok ]; then echo "PASS $1"; pass=$((pass + 1)); else echo "FAIL $1"; sed 's/^/    /' "$TMP/out" 2>/dev/null | head -5; fail=$((fail + 1)); fi; }

# Docker shim: records its arguments, takes the source tar on stdin, answers with a vendor/ tar.
make_docker_shim() {
  mkdir -p "$TMP/dshim"
  cat > "$TMP/dshim/docker" <<EOF
#!/bin/sh
printf '%s\n' "\$@" > "$TMP/docker-args"
printf '%s\n' "\${WSLENV:-}" > "$TMP/docker-wslenv"
d=\$(mktemp -d) && tar -x -C "\$d" && mkdir -p "\$d/vendor" && printf 'package x\n' > "\$d/vendor/x.go" && printf '# x\n' > "\$d/vendor/modules.txt" && tar -C "\$d" -cf - vendor
EOF
  chmod +x "$TMP/dshim/docker"
}

test_update_and_verify() {
  local r; r=$(fresh_repo a)
  update "$r" 9.9.9 "$COMMIT" || return 1
  grep -qx 'version=9.9.9' "$r/infra/hydra/hydra.lock" || return 1
  grep -qx "commit=$COMMIT" "$r/infra/hydra/hydra.lock" || return 1
  [ "$(cat "$r/infra/hydra/hydra.executables")" = "scripts/run.sh" ] || return 1
  [ "$(grep -c '^[0-9a-f]\{64\}  [^ *]' "$r/infra/hydra/hydra.sha256sums")" -eq 8 ] || return 1
  grep -q '  vendor/example.com/lib/lib.go$' "$r/infra/hydra/hydra.sha256sums" || return 1
  grep -q '  oryx/gen.go$' "$r/infra/hydra/hydra.sha256sums" || return 1
  git -C "$r" ls-files -s infra/hydra/source/scripts/run.sh | grep -q '^100755 ' || return 1
  git -C "$r" ls-files --error-unmatch infra/hydra/source/oryx/gen.go >/dev/null 2>&1 || return 1
  verify "$r" || return 1
  grep -qx 'OK: 8 files match hydra-9.9.9' "$TMP/out"
}

test_wrong_commit_keeps_tree() {
  local r before; r=$(fresh_repo b)
  update "$r" 9.9.9 "$COMMIT" || return 1
  before=$(snapshot "$r")
  update "$r" 9.9.9 0123456789abcdef0123456789abcdef01234567 && return 1
  grep -q 'commit mismatch' "$TMP/out" || return 1
  [ "$(snapshot "$r")" = "$before" ]
}

test_archive_without_commit_id() {
  local r; r=$(fresh_repo c)
  DL=$(url_of "$TMP/dl-plain") update "$r" 9.9.9 "$COMMIT" && return 1
  grep -q 'no commit id' "$TMP/out" && [ ! -e "$r/infra/hydra/source" ]
}

test_download_failure_keeps_tree() {
  local r before; r=$(fresh_repo d)
  update "$r" 9.9.9 "$COMMIT" || return 1
  before=$(snapshot "$r")
  update "$r" 9.9.8 "$COMMIT" && return 1
  [ "$(snapshot "$r")" = "$before" ]
}

test_vendor_failure_keeps_tree() {
  local r before; r=$(fresh_repo e)
  update "$r" 9.9.9 "$COMMIT" || return 1
  before=$(snapshot "$r")
  GOV="$TMP/failvendor" update "$r" 9.9.9 "$COMMIT" && return 1
  [ "$(snapshot "$r")" = "$before" ]
}

test_changed_byte_in_vendor() {
  local r; r=$(fresh_repo f)
  update "$r" 9.9.9 "$COMMIT" || return 1
  printf 'package lib // changed\n' > "$r/infra/hydra/source/vendor/example.com/lib/lib.go"
  verify "$r"; [ $? -eq 1 ] || return 1
  grep -qx 'changed: vendor/example.com/lib/lib.go' "$TMP/out"
}

test_extra_in_vendor() {
  local r; r=$(fresh_repo g)
  update "$r" 9.9.9 "$COMMIT" || return 1
  printf 'package evil\n' > "$r/infra/hydra/source/vendor/example.com/lib/evil.go"
  verify "$r"; [ $? -eq 1 ] || return 1
  grep -qx 'extra: vendor/example.com/lib/evil.go' "$TMP/out"
}

test_upstream_detects_coordinated_edit() {
  local r h; r=$(fresh_repo h)
  update "$r" 9.9.9 "$COMMIT" || return 1
  # Change a file AND its checksum line: the tree still matches the list, but not the tag.
  printf 'changed\n' > "$r/infra/hydra/source/README"
  h=$(sha256sum "$r/infra/hydra/source/README" | cut -c1-64)
  sed -i "s#^[0-9a-f]\{64\}  README\$#$h  README#" "$r/infra/hydra/hydra.sha256sums"
  git -C "$r" add -A --force infra/hydra
  verify "$r" || return 1
  HYDRA_DOWNLOAD_BASE="$BASE" HYDRA_GO_VENDOR="$TMP/fakevendor" verify "$r" --upstream; [ $? -eq 1 ] || return 1
  grep -qx 'upstream: README' "$TMP/out"
}

test_longpaths_required_on_windows() {
  local r out; r=$(fresh_repo i)
  update "$r" 9.9.9 "$COMMIT" || return 1
  git -C "$r" config --unset core.longpaths
  VENDOR_OS=MINGW64_NT-10.0 verify "$r"; [ $? -eq 1 ] || return 1
  grep -q 'git config core.longpaths true' "$TMP/out" || return 1
  VENDOR_OS=Linux verify "$r" || return 1
  git -C "$r" config core.longpaths true
  VENDOR_OS=MINGW64_NT-10.0 verify "$r" || return 1
  # Outside a git repository (a copy, the image build) there is no checkout to protect.
  out="$TMP/copy-i" && mkdir -p "$out" && cp -R "$r/infra/hydra" "$out/hydra"
  VENDOR_OS=MINGW64_NT-10.0 HYDRA_VENDOR_DIR="$out/hydra" bash "$VERIFY" >"$TMP/out" 2>&1
}

test_default_vendor_passes_proxy_env() {
  local r args; r=$(fresh_repo j)
  make_docker_shim
  env -u HTTP_PROXY -u HTTPS_PROXY -u NO_PROXY -u GOSUMDB -u GONOSUMDB -u GOPRIVATE -u http_proxy -u no_proxy -u WSLENV \
    PATH="$TMP/dshim:$PATH" GOPROXY=https://goproxy.example https_proxy=http://proxy.example:8080 HYDRA_GO_IMAGE=golang:test-image \
    HYDRA_DOWNLOAD_BASE="$BASE" HYDRA_VENDOR_DIR="$r/infra/hydra" bash "$UPDATE" 9.9.9 "$COMMIT" >"$TMP/out" 2>&1 || return 1
  args=$(tr '\n' ' ' < "$TMP/docker-args")
  case "$args" in *"-e GOPROXY "*) ;; *) return 1 ;; esac
  case "$args" in *" -i "*) ;; *) return 1 ;; esac
  case "$args" in *"golang:test-image"*) ;; *) return 1 ;; esac
  case "$args" in *"HTTP_PROXY"*) return 1 ;; esac
  case "$args" in *"-e https_proxy "*) ;; *) return 1 ;; esac
  # Through "wsl -e docker" only variables named in WSLENV reach docker: every one that is passed.
  grep -qx 'GOPROXY:https_proxy' "$TMP/docker-wslenv" || return 1
  [ -f "$r/infra/hydra/source/vendor/x.go" ] && grep -qx 'go_image=golang:test-image' "$r/infra/hydra/hydra.lock"
}

test_upstream_uses_lock_go_image() {
  local r; r=$(fresh_repo k)
  make_docker_shim
  env -u HYDRA_GO_VENDOR PATH="$TMP/dshim:$PATH" HYDRA_GO_IMAGE=golang:recorded-image \
    HYDRA_DOWNLOAD_BASE="$BASE" HYDRA_VENDOR_DIR="$r/infra/hydra" bash "$UPDATE" 9.9.9 "$COMMIT" >"$TMP/out" 2>&1 || return 1
  rm -f "$TMP/docker-args"
  env -u HYDRA_GO_IMAGE -u HYDRA_GO_VENDOR PATH="$TMP/dshim:$PATH" HYDRA_DOWNLOAD_BASE="$BASE" \
    HYDRA_VENDOR_DIR="$r/infra/hydra" bash "$VERIFY" --upstream >"$TMP/out" 2>&1 || return 1
  grep -qx 'golang:recorded-image' "$TMP/docker-args"
}

for t in ${ONLY:-test_update_and_verify test_wrong_commit_keeps_tree test_archive_without_commit_id test_download_failure_keeps_tree test_vendor_failure_keeps_tree test_changed_byte_in_vendor test_extra_in_vendor test_upstream_detects_coordinated_edit test_longpaths_required_on_windows test_default_vendor_passes_proxy_env test_upstream_uses_lock_go_image}; do
  if $t; then check "$t" ok; else check "$t" fail; fi
done
echo "Result: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
