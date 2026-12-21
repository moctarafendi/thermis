-- Manual DDL for environments that are already initialised (DBA rule: Prisma migrations run only
-- at the initial setup; later schema changes are applied by hand).
--
-- Same change as prisma/migrations/20261222090000_local_account_totp/migration.sql:
--   * LocalAccount: totpSecretEnc, totpEnabledAt, totpLastUsedStep (TOTP MFA of local accounts)
--   * LocalAccountRecoveryCode table: hashed one-time recovery codes, deleted with the account
--
-- Run against the `thermis` database (not thermis_hydra), as the schema owner. Idempotent.
--
-- If this environment also tracks Prisma migrations (_prisma_migrations exists), record the
-- migration as applied afterwards so `prisma migrate deploy` does not try to run it again:
--   npx prisma migrate resolve --applied 20261222090000_local_account_totp

BEGIN;

ALTER TABLE "LocalAccount"
    ADD COLUMN IF NOT EXISTS "totpSecretEnc" TEXT,
    ADD COLUMN IF NOT EXISTS "totpEnabledAt" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "totpLastUsedStep" INTEGER;

CREATE TABLE IF NOT EXISTS "LocalAccountRecoveryCode" (
    "id" UUID NOT NULL,
    "localAccountId" UUID NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LocalAccountRecoveryCode_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LocalAccountRecoveryCode_localAccountId_fkey" FOREIGN KEY ("localAccountId") REFERENCES "LocalAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "LocalAccountRecoveryCode_localAccountId_idx" ON "LocalAccountRecoveryCode"("localAccountId");

COMMIT;

-- Rollback (only if the feature is withdrawn; enrolled authenticators and recovery codes are lost):
--   DROP TABLE IF EXISTS "LocalAccountRecoveryCode";
--   ALTER TABLE "LocalAccount" DROP COLUMN IF EXISTS "totpSecretEnc", DROP COLUMN IF EXISTS "totpEnabledAt", DROP COLUMN IF EXISTS "totpLastUsedStep";
