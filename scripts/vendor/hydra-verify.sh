#!/usr/bin/env bash
# Checks that infra/hydra/source is exactly Hydra's tag plus the Go modules `go mod vendor` produced
# for it, as recorded by hydra-update.sh. Used by CI and by the Hydra image build.
#
#   bash scripts/vendor/hydra-verify.sh              offline
#   bash scripts/vendor/hydra-verify.sh --upstream   also re-import the tag commit recorded in hydra.lock
#                                                    (GitHub + Go module proxy, needs Docker and network)
#
# Output and exit codes: see vendor-verify.sh. On Windows it first requires core.longpaths=true.
# Env: HYDRA_VENDOR_DIR (default <repo>/infra/hydra); for --upstream also those of hydra-update.sh.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=scripts/vendor/vendor-lib.sh
. "$here/vendor-lib.sh"
vendor_require_longpaths "${HYDRA_VENDOR_DIR:-$here/../../infra/hydra}" || exit 1
exec bash "$here/vendor-verify.sh" hydra "$@"
