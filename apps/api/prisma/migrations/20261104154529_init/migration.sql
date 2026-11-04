-- CreateEnum
CREATE TYPE "ApplicationType" AS ENUM ('WEB', 'SPA', 'NATIVE', 'M2M');

-- CreateEnum
CREATE TYPE "DeploymentEnvironment" AS ENUM ('DEVELOPMENT', 'UAT', 'PRODUCTION');

-- CreateEnum
CREATE TYPE "ApplicationStatus" AS ENUM ('PROVISIONING', 'ACTIVE', 'DISABLED', 'FAILED');

-- CreateEnum
CREATE TYPE "ClientType" AS ENUM ('PUBLIC', 'CONFIDENTIAL');

-- CreateEnum
CREATE TYPE "SyncStatus" AS ENUM ('UNKNOWN', 'IN_SYNC', 'DRIFTED', 'MISSING_IN_HYDRA');

-- CreateEnum
CREATE TYPE "CredentialKind" AS ENUM ('CLIENT_SECRET', 'PRIVATE_KEY_JWT');

-- CreateEnum
CREATE TYPE "CredentialStatus" AS ENUM ('ACTIVE', 'SUPERSEDED', 'REVOKED');

-- CreateEnum
CREATE TYPE "ScopeKind" AS ENUM ('IDENTITY', 'RESOURCE');

-- CreateEnum
CREATE TYPE "ClaimSource" AS ENUM ('STATIC', 'USER_CLAIM');

-- CreateEnum
CREATE TYPE "ClaimTarget" AS ENUM ('ID_TOKEN', 'ACCESS_TOKEN', 'BOTH');

-- CreateEnum
CREATE TYPE "IdentityProviderType" AS ENUM ('ENTRA_ID', 'AZURE_AD_B2C', 'ENTRA_EXTERNAL_ID', 'GENERIC_OIDC', 'LOCAL');

-- CreateEnum
CREATE TYPE "ProviderStatus" AS ENUM ('DRAFT', 'ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "HealthStatus" AS ENUM ('UNKNOWN', 'HEALTHY', 'DEGRADED', 'UNHEALTHY');

-- CreateEnum
CREATE TYPE "EntraTenancy" AS ENUM ('SINGLE_TENANT', 'MULTI_TENANT');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('ACTIVE', 'LOCKED', 'DISABLED');

-- CreateEnum
CREATE TYPE "AdministratorStatus" AS ENUM ('INVITED', 'ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('ADMIN', 'SYSTEM', 'SERVICE');

-- CreateEnum
CREATE TYPE "AuditOutcome" AS ENUM ('SUCCESS', 'FAILURE');

-- CreateEnum
CREATE TYPE "ConfigEntityType" AS ENUM ('APPLICATION', 'IDENTITY_PROVIDER', 'SCOPE', 'API_RESOURCE', 'TOKEN_POLICY');

-- CreateEnum
CREATE TYPE "AuthEventType" AS ENUM ('LOGIN_SUCCESS', 'LOGIN_FAILURE', 'LOGIN_REJECTED', 'CONSENT_GRANTED', 'CONSENT_DENIED', 'LOGOUT');

-- CreateTable
CREATE TABLE "Application" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "type" "ApplicationType" NOT NULL,
    "owner" TEXT NOT NULL,
    "businessDomain" TEXT NOT NULL,
    "environment" "DeploymentEnvironment" NOT NULL,
    "logoUrl" TEXT,
    "status" "ApplicationStatus" NOT NULL DEFAULT 'PROVISIONING',
    "statusReason" TEXT,
    "requirePkce" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "tokenPolicyId" UUID,
    "accessTokenTtl" INTEGER,
    "idTokenTtl" INTEGER,
    "refreshTokenTtl" INTEGER,
    "issueRefreshToken" BOOLEAN,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "disabledAt" TIMESTAMP(3),

    CONSTRAINT "Application_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OAuthClient" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "hydraClientId" TEXT NOT NULL,
    "clientType" "ClientType" NOT NULL,
    "tokenEndpointAuthMethod" TEXT NOT NULL,
    "grantTypes" TEXT[],
    "responseTypes" TEXT[],
    "accessTokenStrategy" TEXT NOT NULL DEFAULT 'opaque',
    "skipConsent" BOOLEAN NOT NULL DEFAULT false,
    "configHash" TEXT,
    "syncStatus" "SyncStatus" NOT NULL DEFAULT 'UNKNOWN',
    "syncDetail" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OAuthClient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RedirectUri" (
    "id" UUID NOT NULL,
    "oauthClientId" UUID NOT NULL,
    "uri" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RedirectUri_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PostLogoutRedirectUri" (
    "id" UUID NOT NULL,
    "oauthClientId" UUID NOT NULL,
    "uri" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PostLogoutRedirectUri_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClientCredential" (
    "id" UUID NOT NULL,
    "oauthClientId" UUID NOT NULL,
    "kind" "CredentialKind" NOT NULL,
    "status" "CredentialStatus" NOT NULL DEFAULT 'ACTIVE',
    "jwksUri" TEXT,
    "keyIds" TEXT[],
    "expiresAt" TIMESTAMP(3),
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supersededAt" TIMESTAMP(3),

    CONSTRAINT "ClientCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiResource" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "audience" TEXT NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApiResource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Scope" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "description" TEXT,
    "kind" "ScopeKind" NOT NULL,
    "apiResourceId" UUID,
    "claims" TEXT[],
    "system" BOOLEAN NOT NULL DEFAULT false,
    "showInConsent" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Scope_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicationScope" (
    "applicationId" UUID NOT NULL,
    "scopeId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApplicationScope_pkey" PRIMARY KEY ("applicationId","scopeId")
);

-- CreateTable
CREATE TABLE "ApplicationAudience" (
    "applicationId" UUID NOT NULL,
    "apiResourceId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApplicationAudience_pkey" PRIMARY KEY ("applicationId","apiResourceId")
);

-- CreateTable
CREATE TABLE "ResourcePermission" (
    "id" UUID NOT NULL,
    "apiResourceId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ResourcePermission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicationPermission" (
    "applicationId" UUID NOT NULL,
    "permissionId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApplicationPermission_pkey" PRIMARY KEY ("applicationId","permissionId")
);

-- CreateTable
CREATE TABLE "ApplicationClaim" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "claimName" TEXT NOT NULL,
    "source" "ClaimSource" NOT NULL,
    "value" TEXT NOT NULL,
    "target" "ClaimTarget" NOT NULL DEFAULT 'BOTH',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApplicationClaim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TokenPolicy" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "accessTokenTtl" INTEGER NOT NULL,
    "idTokenTtl" INTEGER NOT NULL,
    "refreshTokenTtl" INTEGER NOT NULL,
    "clientCredentialsTtl" INTEGER NOT NULL,
    "issueRefreshToken" BOOLEAN NOT NULL DEFAULT true,
    "accessTokenStrategy" TEXT NOT NULL DEFAULT 'opaque',
    "system" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TokenPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IdentityProvider" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "type" "IdentityProviderType" NOT NULL,
    "description" TEXT,
    "tenant" TEXT,
    "status" "ProviderStatus" NOT NULL DEFAULT 'DRAFT',
    "loginButtonLabel" TEXT,
    "displayOrder" INTEGER NOT NULL DEFAULT 100,
    "trustEmail" BOOLEAN NOT NULL DEFAULT false,
    "healthStatus" "HealthStatus" NOT NULL DEFAULT 'UNKNOWN',
    "lastHealthCheckAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IdentityProvider_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OidcProviderConfig" (
    "providerId" UUID NOT NULL,
    "issuer" TEXT NOT NULL,
    "discoveryUrl" TEXT,
    "clientId" TEXT NOT NULL,
    "clientSecretEnvelope" TEXT,
    "tokenEndpointAuthMethod" TEXT NOT NULL DEFAULT 'client_secret_post',
    "authorizationEndpoint" TEXT NOT NULL,
    "tokenEndpoint" TEXT NOT NULL,
    "userinfoEndpoint" TEXT,
    "jwksUri" TEXT NOT NULL,
    "endSessionEndpoint" TEXT,
    "scopes" TEXT[],
    "responseType" TEXT NOT NULL DEFAULT 'code',
    "usePkce" BOOLEAN NOT NULL DEFAULT true,
    "metadataFetchedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OidcProviderConfig_pkey" PRIMARY KEY ("providerId")
);

-- CreateTable
CREATE TABLE "EntraIdConfig" (
    "providerId" UUID NOT NULL,
    "tenantId" TEXT NOT NULL,
    "tenancy" "EntraTenancy" NOT NULL DEFAULT 'SINGLE_TENANT',
    "allowedTenantIds" TEXT[],
    "cloudInstance" TEXT NOT NULL DEFAULT 'https://login.microsoftonline.com',

    CONSTRAINT "EntraIdConfig_pkey" PRIMARY KEY ("providerId")
);

-- CreateTable
CREATE TABLE "AzureB2CConfig" (
    "providerId" UUID NOT NULL,
    "tenantName" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "policy" TEXT NOT NULL,
    "customDomain" TEXT,

    CONSTRAINT "AzureB2CConfig_pkey" PRIMARY KEY ("providerId")
);

-- CreateTable
CREATE TABLE "EntraExternalIdConfig" (
    "providerId" UUID NOT NULL,
    "tenantSubdomain" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "customDomain" TEXT,

    CONSTRAINT "EntraExternalIdConfig_pkey" PRIMARY KEY ("providerId")
);

-- CreateTable
CREATE TABLE "ProviderClaimMapping" (
    "id" UUID NOT NULL,
    "providerId" UUID NOT NULL,
    "sourceClaim" TEXT NOT NULL,
    "targetClaim" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderClaimMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderHealthCheck" (
    "id" UUID NOT NULL,
    "providerId" UUID NOT NULL,
    "status" "HealthStatus" NOT NULL,
    "checks" JSONB NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "triggeredBy" TEXT,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderHealthCheck_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicationIdentityProvider" (
    "applicationId" UUID NOT NULL,
    "providerId" UUID NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApplicationIdentityProvider_pkey" PRIMARY KEY ("applicationId","providerId")
);

-- CreateTable
CREATE TABLE "FederatedIdentity" (
    "id" UUID NOT NULL,
    "providerId" UUID NOT NULL,
    "upstreamSubject" TEXT NOT NULL,
    "email" TEXT,
    "displayName" TEXT,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FederatedIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LocalAccount" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "status" "AccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "passwordChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LocalAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Administrator" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "subject" TEXT,
    "status" "AdministratorStatus" NOT NULL DEFAULT 'INVITED',
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Administrator_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Role" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "system" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Role_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Permission" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "description" TEXT,

    CONSTRAINT "Permission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RolePermission" (
    "roleId" UUID NOT NULL,
    "permissionId" UUID NOT NULL,

    CONSTRAINT "RolePermission_pkey" PRIMARY KEY ("roleId","permissionId")
);

-- CreateTable
CREATE TABLE "AdministratorRole" (
    "administratorId" UUID NOT NULL,
    "roleId" UUID NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdministratorRole_pkey" PRIMARY KEY ("administratorId","roleId")
);

-- CreateTable
CREATE TABLE "AdminSession" (
    "id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "administratorId" UUID NOT NULL,
    "hydraSid" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "AdminSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminLoginTransaction" (
    "id" TEXT NOT NULL,
    "codeVerifier" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "returnTo" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdminLoginTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" UUID NOT NULL,
    "actorType" "ActorType" NOT NULL,
    "actorId" TEXT,
    "actorEmail" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT,
    "targetName" TEXT,
    "outcome" "AuditOutcome" NOT NULL DEFAULT 'SUCCESS',
    "details" JSONB,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConfigurationHistory" (
    "id" UUID NOT NULL,
    "entityType" "ConfigEntityType" NOT NULL,
    "entityId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "changeSummary" TEXT,
    "changedById" TEXT,
    "changedByEmail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConfigurationHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthEvent" (
    "id" UUID NOT NULL,
    "type" "AuthEventType" NOT NULL,
    "clientId" TEXT,
    "providerId" UUID,
    "subject" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TokenIssuanceStat" (
    "clientId" TEXT NOT NULL,
    "grantType" TEXT NOT NULL,
    "bucketStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "denied" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "TokenIssuanceStat_pkey" PRIMARY KEY ("clientId","grantType","bucketStart")
);

-- CreateIndex
CREATE INDEX "Application_status_idx" ON "Application"("status");

-- CreateIndex
CREATE INDEX "Application_businessDomain_idx" ON "Application"("businessDomain");

-- CreateIndex
CREATE INDEX "Application_environment_idx" ON "Application"("environment");

-- CreateIndex
CREATE UNIQUE INDEX "OAuthClient_applicationId_key" ON "OAuthClient"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "OAuthClient_hydraClientId_key" ON "OAuthClient"("hydraClientId");

-- CreateIndex
CREATE UNIQUE INDEX "RedirectUri_oauthClientId_uri_key" ON "RedirectUri"("oauthClientId", "uri");

-- CreateIndex
CREATE UNIQUE INDEX "PostLogoutRedirectUri_oauthClientId_uri_key" ON "PostLogoutRedirectUri"("oauthClientId", "uri");

-- CreateIndex
CREATE INDEX "ClientCredential_oauthClientId_status_idx" ON "ClientCredential"("oauthClientId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ApiResource_name_key" ON "ApiResource"("name");

-- CreateIndex
CREATE UNIQUE INDEX "ApiResource_audience_key" ON "ApiResource"("audience");

-- CreateIndex
CREATE UNIQUE INDEX "Scope_name_key" ON "Scope"("name");

-- CreateIndex
CREATE UNIQUE INDEX "ResourcePermission_apiResourceId_name_key" ON "ResourcePermission"("apiResourceId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "ApplicationClaim_applicationId_claimName_key" ON "ApplicationClaim"("applicationId", "claimName");

-- CreateIndex
CREATE UNIQUE INDEX "TokenPolicy_name_key" ON "TokenPolicy"("name");

-- CreateIndex
CREATE UNIQUE INDEX "IdentityProvider_slug_key" ON "IdentityProvider"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderClaimMapping_providerId_targetClaim_key" ON "ProviderClaimMapping"("providerId", "targetClaim");

-- CreateIndex
CREATE INDEX "ProviderHealthCheck_providerId_checkedAt_idx" ON "ProviderHealthCheck"("providerId", "checkedAt");

-- CreateIndex
CREATE INDEX "FederatedIdentity_email_idx" ON "FederatedIdentity"("email");

-- CreateIndex
CREATE UNIQUE INDEX "FederatedIdentity_providerId_upstreamSubject_key" ON "FederatedIdentity"("providerId", "upstreamSubject");

-- CreateIndex
CREATE UNIQUE INDEX "LocalAccount_email_key" ON "LocalAccount"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Administrator_email_key" ON "Administrator"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Administrator_subject_key" ON "Administrator"("subject");

-- CreateIndex
CREATE UNIQUE INDEX "Role_key_key" ON "Role"("key");

-- CreateIndex
CREATE UNIQUE INDEX "Permission_key_key" ON "Permission"("key");

-- CreateIndex
CREATE UNIQUE INDEX "AdminSession_tokenHash_key" ON "AdminSession"("tokenHash");

-- CreateIndex
CREATE INDEX "AdminSession_administratorId_idx" ON "AdminSession"("administratorId");

-- CreateIndex
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_targetType_targetId_idx" ON "AuditLog"("targetType", "targetId");

-- CreateIndex
CREATE INDEX "AuditLog_action_idx" ON "AuditLog"("action");

-- CreateIndex
CREATE INDEX "AuditLog_actorId_idx" ON "AuditLog"("actorId");

-- CreateIndex
CREATE INDEX "ConfigurationHistory_entityType_entityId_idx" ON "ConfigurationHistory"("entityType", "entityId");

-- CreateIndex
CREATE UNIQUE INDEX "ConfigurationHistory_entityType_entityId_version_key" ON "ConfigurationHistory"("entityType", "entityId", "version");

-- CreateIndex
CREATE INDEX "AuthEvent_createdAt_idx" ON "AuthEvent"("createdAt");

-- CreateIndex
CREATE INDEX "AuthEvent_clientId_createdAt_idx" ON "AuthEvent"("clientId", "createdAt");

-- CreateIndex
CREATE INDEX "TokenIssuanceStat_bucketStart_idx" ON "TokenIssuanceStat"("bucketStart");

-- AddForeignKey
ALTER TABLE "Application" ADD CONSTRAINT "Application_tokenPolicyId_fkey" FOREIGN KEY ("tokenPolicyId") REFERENCES "TokenPolicy"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Application" ADD CONSTRAINT "Application_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "Administrator"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OAuthClient" ADD CONSTRAINT "OAuthClient_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RedirectUri" ADD CONSTRAINT "RedirectUri_oauthClientId_fkey" FOREIGN KEY ("oauthClientId") REFERENCES "OAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PostLogoutRedirectUri" ADD CONSTRAINT "PostLogoutRedirectUri_oauthClientId_fkey" FOREIGN KEY ("oauthClientId") REFERENCES "OAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClientCredential" ADD CONSTRAINT "ClientCredential_oauthClientId_fkey" FOREIGN KEY ("oauthClientId") REFERENCES "OAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scope" ADD CONSTRAINT "Scope_apiResourceId_fkey" FOREIGN KEY ("apiResourceId") REFERENCES "ApiResource"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationScope" ADD CONSTRAINT "ApplicationScope_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationScope" ADD CONSTRAINT "ApplicationScope_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationAudience" ADD CONSTRAINT "ApplicationAudience_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationAudience" ADD CONSTRAINT "ApplicationAudience_apiResourceId_fkey" FOREIGN KEY ("apiResourceId") REFERENCES "ApiResource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResourcePermission" ADD CONSTRAINT "ResourcePermission_apiResourceId_fkey" FOREIGN KEY ("apiResourceId") REFERENCES "ApiResource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationPermission" ADD CONSTRAINT "ApplicationPermission_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationPermission" ADD CONSTRAINT "ApplicationPermission_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "ResourcePermission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationClaim" ADD CONSTRAINT "ApplicationClaim_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OidcProviderConfig" ADD CONSTRAINT "OidcProviderConfig_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EntraIdConfig" ADD CONSTRAINT "EntraIdConfig_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AzureB2CConfig" ADD CONSTRAINT "AzureB2CConfig_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EntraExternalIdConfig" ADD CONSTRAINT "EntraExternalIdConfig_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderClaimMapping" ADD CONSTRAINT "ProviderClaimMapping_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderHealthCheck" ADD CONSTRAINT "ProviderHealthCheck_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationIdentityProvider" ADD CONSTRAINT "ApplicationIdentityProvider_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationIdentityProvider" ADD CONSTRAINT "ApplicationIdentityProvider_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FederatedIdentity" ADD CONSTRAINT "FederatedIdentity_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdministratorRole" ADD CONSTRAINT "AdministratorRole_administratorId_fkey" FOREIGN KEY ("administratorId") REFERENCES "Administrator"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdministratorRole" ADD CONSTRAINT "AdministratorRole_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdminSession" ADD CONSTRAINT "AdminSession_administratorId_fkey" FOREIGN KEY ("administratorId") REFERENCES "Administrator"("id") ON DELETE CASCADE ON UPDATE CASCADE;
