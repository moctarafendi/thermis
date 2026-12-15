-- Manual DDL for environments that are already initialised (DBA rule: Prisma migrations run only
-- at the initial setup; later schema changes are applied by hand).
--
-- Same change as prisma/migrations/20261215120000_unknown_domain_fallback/migration.sql:
--   * ApplicationIdentityProvider."isUnknownDomainFallback": e-mail addresses whose domain is not
--     registered go to this provider of the application (at most one per application, e.g.
--     UL360 -> Azure AD B2C). Default false, so no application changes behaviour.
--
-- Run against the `thermis` database (not thermis_hydra), as the schema owner, before deploying
-- the API and login app of this release. Idempotent. Adding a column with a constant default
-- does not rewrite the table (PostgreSQL 11+).
--
-- If this environment also tracks Prisma migrations (_prisma_migrations exists), record the
-- migration as applied afterwards so `prisma migrate deploy` does not try to run it again:
--   npx prisma migrate resolve --applied 20261215120000_unknown_domain_fallback

ALTER TABLE "ApplicationIdentityProvider"
    ADD COLUMN IF NOT EXISTS "isUnknownDomainFallback" BOOLEAN NOT NULL DEFAULT false;

-- Check (expect one row: isUnknownDomainFallback | boolean | NO | false):
--   SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
--    WHERE table_name = 'ApplicationIdentityProvider' AND column_name = 'isUnknownDomainFallback';

-- Rollback (deploy the previous API and login app first; the setting is lost):
--   ALTER TABLE "ApplicationIdentityProvider" DROP COLUMN IF EXISTS "isUnknownDomainFallback";
