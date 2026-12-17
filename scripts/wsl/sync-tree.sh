#!/usr/bin/env bash
# Shared by scripts/dev/wsl/setup.sh and scripts/loadtest/wsl/setup.sh (sourced).
#
# sync_tree REPO DIR [rsync options...]: copies the working tree REPO (uncommitted changes included) to
# DIR on the WSL filesystem, for fast image builds. Windows checkouts have CRLF line endings and every
# file looks executable under /mnt/c; both change Docker's cache keys, so the repository's endings and
# modes are restored. Extra rsync options (e.g. --exclude) protect files that only live in DIR.

sync_tree() {
  local repo=$1 dir=$2
  shift 2
  # A Windows checkout (/mnt/c) without core.longpaths lacks Hydra's long-named test snapshots
  # (infra/hydra/README.md): stop here rather than at the image build.
  # shellcheck source=scripts/vendor/vendor-lib.sh
  . "$repo/scripts/vendor/vendor-lib.sh"
  case "$repo" in /mnt/*) VENDOR_OS=MINGW vendor_require_longpaths "$repo" || return 1 ;; esac

  [ -d "$dir/.git" ] || git clone -q "$repo" "$dir"
  rsync -a --delete \
    --exclude .git/ --exclude node_modules/ --exclude .tools/ --exclude .next/ --exclude dist/ \
    --exclude '*.log' --exclude infra/docker/.env "$@" \
    "$repo/" "$dir/"
  (
    cd "$dir" || exit 1
    # infra/redis/source and infra/hydra/source are kept byte for byte (.gitattributes -text, never
    # converted) and have files with CR on purpose (Redis deps/lua/etc/luavs.bat, Hydra CHANGELOG.md):
    # leave them as they are.
    while IFS= read -r -d '' f; do
      case "$f" in infra/redis/source/* | infra/hydra/source/*) continue ;; esac
      grep -Iq $'\r' "$f" 2>/dev/null && sed -i 's/\r$//' "$f"
    done < <(git ls-files -z; git ls-files -z --others --exclude-standard)
    git ls-files -s | while read -r mode _ _ path; do
      [ -f "$path" ] || continue
      if [ "$mode" = 100755 ]; then chmod 755 "$path"; else chmod 644 "$path"; fi
    done
    git ls-files -z --others --exclude-standard | xargs -0 -r chmod 644
  ) || return 1
  echo "working tree copied to $dir"
}
