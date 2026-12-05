-- AlterTable
ALTER TABLE "IdentityProvider" ADD COLUMN     "changePasswordUrl" TEXT;

-- CreateTable
CREATE TABLE "PasswordHistory" (
    "id" SERIAL NOT NULL,
    "username" VARCHAR(200) NOT NULL,
    "password" VARCHAR(200) NOT NULL,
    "createdDate" TIMESTAMP(3),
    "expiredDate" TIMESTAMP(3),

    CONSTRAINT "PasswordHistory_pkey" PRIMARY KEY ("id")
);
