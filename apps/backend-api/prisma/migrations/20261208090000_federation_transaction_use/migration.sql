-- CreateTable
CREATE TABLE "FederationTransactionUse" (
    "id" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FederationTransactionUse_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FederationTransactionUse_expiresAt_idx" ON "FederationTransactionUse"("expiresAt");
