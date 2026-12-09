#!/usr/bin/env bash
# Backs up the two Thermis databases (Thermis/Prisma and Hydra) as pg_dump custom-format files, with
# checksums, and removes backups older than KEEP_DAYS. Runbook: docs/backup-restore.md.
#
#   PGHOST=db.internal PGUSER=thermis PGPASSWORD=... BACKUP_DIR=/srv/backups scripts/ops/backup-db.sh
#
# Connection: the usual libpq variables (PGHOST, PGPORT, PGUSER, PGPASSWORD or ~/.pgpass, PGSSLMODE).
# THERMIS_DB (default thermis) and HYDRA_DB (default hydra) name the databases. pg_dump must be the
# same major version as the server or newer.
set -euo pipefail

: "${PGHOST:?set PGHOST}" "${PGUSER:?set PGUSER}"
THERMIS_DB="${THERMIS_DB:-thermis}"
HYDRA_DB="${HYDRA_DB:-hydra}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
target="$BACKUP_DIR/$stamp"

umask 077 # backups hold personal data and hashed secrets: owner only
mkdir -p "$target"
# Fixed file names (thermis.dump, hydra.dump) whatever the databases are called.
dump() {
  echo "$(date -u +%H:%M:%S) dumping $1"
  pg_dump --format=custom --compress=6 --no-owner --no-privileges --file "$target/$2" --dbname "$1"
  pg_restore --list "$target/$2" > /dev/null # the archive is readable
}
dump "$THERMIS_DB" thermis.dump
dump "$HYDRA_DB" hydra.dump
printf 'thermis.dump %s\nhydra.dump %s\nhost %s\n' "$THERMIS_DB" "$HYDRA_DB" "$PGHOST" > "$target/MANIFEST"
(cd "$target" && sha256sum ./*.dump > SHA256SUMS)
echo "$stamp" > "$BACKUP_DIR/LATEST"
echo "$(date -u +%H:%M:%S) backup written to $target"

# Retention: whole backup folders older than KEEP_DAYS.
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*Z' -mtime +"$KEEP_DAYS" -print -exec rm -rf {} +
