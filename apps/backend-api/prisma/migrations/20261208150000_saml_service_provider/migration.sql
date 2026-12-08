-- AlterEnum
ALTER TYPE "ApplicationType" ADD VALUE 'SAML';

-- CreateTable
CREATE TABLE "SamlServiceProvider" (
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

-- CreateIndex
CREATE UNIQUE INDEX "SamlServiceProvider_applicationId_key" ON "SamlServiceProvider"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "SamlServiceProvider_entityId_key" ON "SamlServiceProvider"("entityId");

-- AddForeignKey
ALTER TABLE "SamlServiceProvider" ADD CONSTRAINT "SamlServiceProvider_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;
