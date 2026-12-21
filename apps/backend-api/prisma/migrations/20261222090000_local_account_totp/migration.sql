-- AlterTable
ALTER TABLE "LocalAccount" ADD COLUMN     "totpEnabledAt" TIMESTAMP(3),
ADD COLUMN     "totpLastUsedStep" INTEGER,
ADD COLUMN     "totpSecretEnc" TEXT;

-- CreateTable
CREATE TABLE "LocalAccountRecoveryCode" (
    "id" UUID NOT NULL,
    "localAccountId" UUID NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LocalAccountRecoveryCode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LocalAccountRecoveryCode_localAccountId_idx" ON "LocalAccountRecoveryCode"("localAccountId");

-- AddForeignKey
ALTER TABLE "LocalAccountRecoveryCode" ADD CONSTRAINT "LocalAccountRecoveryCode_localAccountId_fkey" FOREIGN KEY ("localAccountId") REFERENCES "LocalAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
