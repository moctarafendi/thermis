-- Manual DDL for environments that are already initialised (DBA rule: Prisma migrations run only
-- at the initial setup; later schema changes are applied by hand).
--
-- Same change as prisma/migrations/20261203090000_password_history_change_password/migration.sql:
--   * IdentityProvider.changePasswordUrl  (target of /Account/ChangePassword)
--   * PasswordHistory table               (/api/PasswordHistory, port of the Duende table)
--
-- Run against the `thermis` database (not thermis_hydra), as the schema owner. Idempotent.
--
-- If this environment also tracks Prisma migrations (_prisma_migrations exists), record the
-- migration as applied afterwards so `prisma migrate deploy` does not try to run it again:
--   npx prisma migrate resolve --applied 20261203090000_password_history_change_password

BEGIN;

ALTER TABLE "IdentityProvider" ADD COLUMN IF NOT EXISTS "changePasswordUrl" TEXT;

CREATE TABLE IF NOT EXISTS "PasswordHistory" (
    "id" SERIAL NOT NULL,
    "username" VARCHAR(200) NOT NULL,
    "password" VARCHAR(200) NOT NULL,
    "createdDate" TIMESTAMP(3),
    "expiredDate" TIMESTAMP(3),

    CONSTRAINT "PasswordHistory_pkey" PRIMARY KEY ("id")
);

COMMIT;

-- Rollback (only if the feature is withdrawn; drops the password history):
--   ALTER TABLE "IdentityProvider" DROP COLUMN IF EXISTS "changePasswordUrl";
--   DROP TABLE IF EXISTS "PasswordHistory";
