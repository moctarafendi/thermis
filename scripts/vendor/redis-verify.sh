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
# The checks live in vendor-verify.sh (shared with Hydra); output and exit codes are unchanged.
exec bash "$(cd "$(dirname "$0")" && pwd)/vendor-verify.sh" redis "$@"
