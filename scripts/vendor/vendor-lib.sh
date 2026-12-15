# shellcheck shell=bash
# Shared helpers of the scripts in scripts/vendor (sourced, not run).

# vendor_require_longpaths <dir>
# On Windows (Git Bash, MSYS, Cygwin) a checkout of infra/hydra/source needs core.longpaths=true:
# eight test snapshots under oauth2/.snapshots/ reach about 276 characters with a usual repo location,
# above the Windows limit of 260, and without the setting git silently fails to write them.
# Returns 1 with a message when <dir> is in a git work tree on Windows without the setting. Outside a
# git work tree (a copy, the image build) there is no checkout to protect. VENDOR_OS overrides
# `uname -s` (tests).
vendor_require_longpaths() {
  case "${VENDOR_OS:-$(uname -s)}" in
    MINGW* | MSYS* | CYGWIN*) ;;
    *) return 0 ;;
  esac
  local d=$1
  while [ ! -d "$d" ]; do d=$(dirname "$d"); done # first import: the folder does not exist yet
  git -C "$d" rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 0
  [ "$(git -C "$d" config --bool core.longpaths 2>/dev/null)" = true ] && return 0
  echo "core.longpaths is off: run  git config core.longpaths true  (see infra/hydra/README.md)" >&2
  return 1
}
