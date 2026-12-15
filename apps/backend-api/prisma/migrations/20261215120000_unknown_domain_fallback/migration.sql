-- E-mail addresses of unregistered domains go to this provider of the application (at most one).
ALTER TABLE "ApplicationIdentityProvider" ADD COLUMN "isUnknownDomainFallback" BOOLEAN NOT NULL DEFAULT false;
