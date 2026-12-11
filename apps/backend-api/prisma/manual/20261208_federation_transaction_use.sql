-- Manual DDL for environments that are already initialised (DBA rule: Prisma migrations run only
-- at the initial setup; later schema changes are applied by hand).
--
-- Same change as prisma/migrations/20261208090000_federation_transaction_use/migration.sql:
--   * FederationTransactionUse table: one row per federation sign-in transaction that was used, so
--     a replayed upstream callback is refused (rows are purged once expired)
--
-- Run against the `thermis` database (not thermis_hydra), as the schema owner. Idempotent.
--
-- If this environment also tracks Prisma migrations (_prisma_migrations exists), record the
-- migration as applied afterwards so `prisma migrate deploy` does not try to run it again:
--   npx prisma migrate resolve --applied 20261208090000_federation_transaction_use

BEGIN;

CREATE TABLE IF NOT EXISTS "FederationTransactionUse" (
    "id" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FederationTransactionUse_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "FederationTransactionUse_expiresAt_idx" ON "FederationTransactionUse"("expiresAt");

COMMIT;

-- Rollback (only if the feature is withdrawn; replay protection of federation callbacks is lost):
--   DROP TABLE IF EXISTS "FederationTransactionUse";
