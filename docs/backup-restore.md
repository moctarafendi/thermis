# Backup and restore

Thermis keeps its state in two PostgreSQL databases and a few secrets. Everything else (containers,
caches, Valkey, Loki, Prometheus) can be rebuilt.

| What | Where | Why it matters |
|---|---|---|
| Database `thermis` (Prisma) | `DATABASE_URL` | Applications, identity providers, accounts, audit log, configuration history, token statistics |
| Database `hydra` | Hydra `DSN` | OAuth clients, signing keys (JWKs), sessions, consents, tokens |
| `THERMIS_ENCRYPTION_KEYS` | API secret | Decrypts upstream IdP client secrets stored in `thermis` |
| Hydra `SECRETS_SYSTEM` | Hydra secret | Decrypts Hydra's signing keys stored in `hydra`. **Without the same value a restored Hydra cannot sign tokens.** |
| SAML signing key pair | `infra/docker/saml/`, secret `saml-bridge` | SPs pin the certificate from our metadata |

Keep the secrets in the secret store (Key Vault / External Secrets), not next to the dumps. A backup
of the databases without these secrets cannot be used; a backup with them must be protected like the
secrets themselves.

If the databases are on a managed PostgreSQL with point-in-time recovery, that is the primary backup;
the dumps below are then a second, portable copy (and the way to copy data between environments).

## Taking a backup

```bash
PGHOST=db.internal PGUSER=thermis PGPASSWORD=… PGSSLMODE=require \
THERMIS_DB=thermis HYDRA_DB=hydra BACKUP_DIR=/srv/backups KEEP_DAYS=14 \
scripts/ops/backup-db.sh
```

- Writes `/srv/backups/<UTC timestamp>/thermis.dump`, `hydra.dump` (pg_dump custom format),
  `SHA256SUMS` and `MANIFEST`, checks that each archive is readable, updates `LATEST` and removes
  folders older than `KEEP_DAYS`. Files are created owner-only (`umask 077`).
- `pg_dump` must be the server's major version or newer (the `postgres:<version>` image works:
  `docker run --rm -e PG… -v /srv/backups:/srv/backups postgres:17 bash scripts/ops/backup-db.sh`).
- Run it daily (cron on the Docker host, or a Kubernetes CronJob with the same image and the
  database credentials from the existing secrets), and copy the folder off the host (object storage
  with versioning / immutability).
- The two databases are dumped one after the other, not in one snapshot. Thermis mirrors Hydra's
  clients, so a client changed in between can differ after a restore: reconciliation (below) reports
  and repairs it.

## Restoring

1. Stop everything that writes: `docker compose stop api auth gateway saml-bridge hydra hydra-janitor`
   (Kubernetes: scale those Deployments to 0 and suspend the janitor CronJob).
2. Make sure the restored services will get the **same** `THERMIS_ENCRYPTION_KEYS` and Hydra
   `SECRETS_SYSTEM` as when the backup was taken.
3. Restore (overwrites the databases; refuses without `--yes`, checks the checksums first):
   ```bash
   PGHOST=… PGUSER=… PGPASSWORD=… THERMIS_DB=thermis HYDRA_DB=hydra \
   scripts/ops/restore-db.sh /srv/backups/20261209T010000Z --yes
   ```
4. Start Hydra, then the API (`api-migrate` applies migrations newer than the backup), then auth,
   gateway, portal, saml-bridge.
5. Check:
   - `GET /health/ready` of the API is 200 (database and Hydra reachable);
   - portal → Reconciliation → run: every application `IN_SYNC` (or repair what it lists);
     CLI: `yarn workspace @thermis/api reconcile`;
   - one sign-in through the portal, one SAML sign-in if SAML applications exist;
   - `/.well-known/openid-configuration/jwks` still serves the same key IDs (else `SECRETS_SYSTEM`
     differs and clients' cached keys no longer match).

## Testing backups

A backup that was never restored is not known to work. At least every quarter, restore the latest
backup into scratch databases on the same server and compare:

```bash
psql -c "create database thermis_restore_test" -c "create database hydra_restore_test" postgres
THERMIS_DB=thermis_restore_test HYDRA_DB=hydra_restore_test scripts/ops/restore-db.sh "$BACKUP_DIR/$(cat $BACKUP_DIR/LATEST)" --yes
psql -Atc 'select count(*) from "Application"' thermis_restore_test   # same as in thermis
psql -Atc 'select count(*) from hydra_client' hydra_restore_test       # same as in hydra
psql -c "drop database thermis_restore_test" -c "drop database hydra_restore_test" postgres
```

(Done on the development database on 2026-12-09: 39/39 Thermis tables, 9/9 applications,
100,390/100,390 audit rows; 16/16 Hydra tables, 9/9 clients, 2/2 signing keys.)
