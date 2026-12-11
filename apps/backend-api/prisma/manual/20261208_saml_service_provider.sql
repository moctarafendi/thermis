-- Manual DDL for environments that are already initialised (DBA rule: Prisma migrations run only
-- at the initial setup; later schema changes are applied by hand).
--
-- Same change as prisma/migrations/20261208150000_saml_service_provider/migration.sql:
--   * ApplicationType gets the value 'SAML'
--   * SamlServiceProvider table (SAML applications managed in the portal, read by the SAML bridge)
--
-- Run against the `thermis` database (not thermis_hydra), as the schema owner. Idempotent.
-- The enum value is added OUTSIDE the transaction below: a value added by ALTER TYPE cannot be used
-- in the transaction that added it, so keep the statements in this order and run the file as it is.
--
-- If this environment also tracks Prisma migrations (_prisma_migrations exists), record the
-- migration as applied afterwards so `prisma migrate deploy` does not try to run it again:
--   npx prisma migrate resolve --applied 20261208150000_saml_service_provider

ALTER TYPE "ApplicationType" ADD VALUE IF NOT EXISTS 'SAML';

BEGIN;

CREATE TABLE IF NOT EXISTS "SamlServiceProvider" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "entityId" TEXT NOT NULL,
    "acsUrl" TEXT NOT NULL,
    "metadataXml" TEXT NOT NULL,
    "nameIdFormat" TEXT NOT NULL DEFAULT 'emailAddress',
    "attributes" JSONB NOT NULL DEFAULT '[]',
    "requireSignedAuthnRequests" BOOLEAN NOT NULL DEFAULT true,
    "signResponse" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SamlServiceProvider_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "SamlServiceProvider_applicationId_key" ON "SamlServiceProvider"("applicationId");
CREATE UNIQUE INDEX IF NOT EXISTS "SamlServiceProvider_entityId_key" ON "SamlServiceProvider"("entityId");

-- ADD CONSTRAINT has no IF NOT EXISTS.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SamlServiceProvider_applicationId_fkey') THEN
        ALTER TABLE "SamlServiceProvider" ADD CONSTRAINT "SamlServiceProvider_applicationId_fkey"
            FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

COMMIT;

-- Rollback (only if SAML applications are withdrawn; delete the SAML applications in the portal first):
--   DROP TABLE IF EXISTS "SamlServiceProvider";
-- PostgreSQL cannot drop a value from an enum; an unused 'SAML' in ApplicationType is harmless.
