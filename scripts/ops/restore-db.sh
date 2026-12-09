#!/usr/bin/env bash
# Restores a backup made by backup-db.sh. DESTRUCTIVE: the target databases are overwritten.
# Stop api, auth, gateway, hydra (and saml-bridge) first. Runbook: docs/backup-restore.md.
#
#   PGHOST=... PGUSER=... PGPASSWORD=... scripts/ops/restore-db.sh /srv/backups/20261209T010000Z --yes
#
# THERMIS_DB / HYDRA_DB name the databases to restore INTO (default thermis / hydra); point them at
# scratch databases to test a backup without touching the real ones.
set -euo pipefail

src="${1:?usage: restore-db.sh <backup folder> --yes}"
[ "${2:-}" = "--yes" ] || { echo "Refusing to overwrite databases without --yes"; exit 2; }
: "${PGHOST:?set PGHOST}" "${PGUSER:?set PGUSER}"
THERMIS_DB="${THERMIS_DB:-thermis}"
HYDRA_DB="${HYDRA_DB:-hydra}"

(cd "$src" && sha256sum --check --quiet SHA256SUMS) || { echo "Checksums do not match: backup damaged"; exit 1; }
restore() {
  echo "$(date -u +%H:%M:%S) restoring $1 into $2"
  pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error --single-transaction --dbname "$2" "$src/$1"
}
restore thermis.dump "$THERMIS_DB"
restore hydra.dump "$HYDRA_DB"
echo "$(date -u +%H:%M:%S) restore done. Next: start Hydra, then the API, and run reconciliation (docs/backup-restore.md)."
