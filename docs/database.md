# Database design

Two PostgreSQL databases:

* **`hydra`** is owned and migrated exclusively by Ory Hydra (`hydra migrate sql up`). Thermis never reads or writes it directly. All access goes through the Hydra Admin API.
* **`thermis`** is owned by the management API and migrated by Prisma (`apps/backend-api/prisma/migrations`).

The schema source of truth is [`apps/backend-api/prisma/schema.prisma`](../apps/backend-api/prisma/schema.prisma). The diagram below is generated from it by `python3 scripts/gen-erd.py`.

## Entity groups

| Group | Tables | Notes |
|---|---|---|
| Applications | `Application`, `OAuthClient`, `RedirectUri`, `PostLogoutRedirectUri`, `ClientCredential` | `OAuthClient` mirrors the desired Hydra state. `configHash` (SHA-256 of the canonical client) drives drift detection. `ClientCredential` stores **metadata only**: no secret, no secret hash. |
| Scopes & APIs | `ApiResource`, `Scope`, `ApplicationScope`, `ApplicationAudience`, `ResourcePermission`, `ApplicationPermission`, `ApplicationClaim` | OAuth scopes (delegated access) are kept separate from `ResourcePermission` (application entitlements emitted as the `permissions` claim). |
| Token policy | `TokenPolicy` | Templates. Per-application overrides live on `Application`. Effective values are written to Hydra per client. |
| Identity providers | `IdentityProvider`, `OidcProviderConfig`, `EntraIdConfig`, `AzureB2CConfig`, `EntraExternalIdConfig`, `ProviderClaimMapping`, `ProviderHealthCheck`, `ApplicationIdentityProvider` | Generic OIDC relying-party settings are shared. Each Microsoft product has its own isolated table. The client secret is an AES-256-GCM envelope bound to the provider id (AAD). |
| Identities | `FederatedIdentity`, `LocalAccount` | `FederatedIdentity.id` **is** the Hydra `sub`, unique per (provider, upstream subject); there is no e-mail auto-linking. `LocalAccount` uses scrypt (N=2^17) with lockout, and optional TOTP: `totpSecretEnc` (vault-encrypted Base32 secret; set with `totpEnabledAt` NULL = enrolment pending), `totpEnabledAt`, `totpLastUsedStep` (replay guard). `LocalAccountRecoveryCode` holds SHA-256 hashes of the one-time recovery codes (`usedAt`), deleted with the account. Migration `20261222090000_local_account_totp`; manual DDL `apps/backend-api/prisma/manual/20261222_local_account_totp.sql`. |
| RBAC | `Administrator`, `Role`, `Permission`, `RolePermission`, `AdministratorRole`, `AdminSession`, `AdminLoginTransaction` | Sessions store a SHA-256 of the opaque cookie value only. |
| Audit & history | `AuditLog`, `ConfigurationHistory` | Details and snapshots pass through the redactor before insert. History is versioned per entity (`entityType`, `entityId`, `version`). |
| Activity | `AuthEvent`, `TokenIssuanceStat` | Written by the login app and the Hydra token hook. Hourly counters, no token material. |
| Password history | `PasswordHistory` | Port of the Duende table behind `/api/PasswordHistory`. `password` is a System.Web.Helpers.Crypto hash (PBKDF2-HMAC-SHA1, Duende format) of password + `PASSWORD_HISTORY_PEPPER`, kept for compatibility with migrated rows. Usernames compared with `lower()`. At most `PASSWORD_HISTORY_LIMIT` rows per user. Added after the initial setup: see `apps/backend-api/prisma/manual/` for the DDL. |

## Integrity rules

* An `ApplicationScope` row restricts deletion of a `Scope`, and an `ApplicationAudience` row restricts deletion of an `ApiResource`, while assigned.
* An `ApplicationIdentityProvider` row restricts deletion of an `IdentityProvider` while it is assigned to an application.
* Optimistic concurrency uses `Application.version` and `IdentityProvider.version`, compared in `updateMany(where: { id, version })`.
* Application status is a state machine: `PROVISIONING → ACTIVE ⇄ DISABLED`, `PROVISIONING → FAILED → (re-save) PROVISIONING`.

## ERD

```mermaid
erDiagram
  Application {
    String id PK
    String name
    String description
    enum_ApplicationType type
    String owner
    String businessDomain
    enum_DeploymentEnvironment environment
    String logoUrl
    enum_ApplicationStatus status
    String statusReason
    Boolean requirePkce
    Int version
    String tokenPolicyId FK
    Int accessTokenTtl
    Int idTokenTtl
    Int refreshTokenTtl
    Boolean issueRefreshToken
    String createdById FK
    DateTime createdAt
    DateTime updatedAt
    DateTime disabledAt
  }
  OAuthClient {
    String id PK
    String applicationId FK
    String hydraClientId FK
    enum_ClientType clientType
    String tokenEndpointAuthMethod
    String_list grantTypes
    String_list responseTypes
    String accessTokenStrategy
    Boolean skipConsent
    String configHash
    enum_SyncStatus syncStatus
    String syncDetail
    DateTime lastSyncedAt
    DateTime createdAt
    DateTime updatedAt
  }
  RedirectUri {
    String id PK
    String oauthClientId FK
    String uri
    DateTime createdAt
  }
  PostLogoutRedirectUri {
    String id PK
    String oauthClientId FK
    String uri
    DateTime createdAt
  }
  ClientCredential {
    String id PK
    String oauthClientId FK
    enum_CredentialKind kind
    enum_CredentialStatus status
    String jwksUri
    String_list keyIds
    DateTime expiresAt
    String createdById FK
    DateTime createdAt
    DateTime supersededAt
  }
  ApiResource {
    String id PK
    String name UK
    String audience UK
    String description
    Boolean enabled
    DateTime createdAt
    DateTime updatedAt
  }
  Scope {
    String id PK
    String name UK
    String displayName
    String description
    enum_ScopeKind kind
    String apiResourceId FK
    String_list claims
    Boolean system
    Boolean showInConsent
    DateTime createdAt
    DateTime updatedAt
  }
  ApplicationScope {
    String applicationId FK
    String scopeId FK
    DateTime createdAt
  }
  ApplicationAudience {
    String applicationId FK
    String apiResourceId FK
    DateTime createdAt
  }
  ResourcePermission {
    String id PK
    String apiResourceId FK
    String name
    String description
    DateTime createdAt
  }
  ApplicationPermission {
    String applicationId FK
    String permissionId FK
    DateTime createdAt
  }
  ApplicationClaim {
    String id PK
    String applicationId FK
    String claimName
    enum_ClaimSource source
    String value
    enum_ClaimTarget target
    DateTime createdAt
  }
  TokenPolicy {
    String id PK
    String name UK
    String description
    Int accessTokenTtl
    Int idTokenTtl
    Int refreshTokenTtl
    Int clientCredentialsTtl
    Boolean issueRefreshToken
    String accessTokenStrategy
    Boolean system
    DateTime createdAt
    DateTime updatedAt
  }
  IdentityProvider {
    String id PK
    String name
    String slug UK
    enum_IdentityProviderType type
    String description
    String tenant
    enum_ProviderStatus status
    String loginButtonLabel
    Int displayOrder
    Boolean trustEmail
    enum_HealthStatus healthStatus
    DateTime lastHealthCheckAt
    Int version
    DateTime createdAt
    DateTime updatedAt
  }
  OidcProviderConfig {
    String providerId PK
    String issuer
    String discoveryUrl
    String clientId FK
    String clientSecretEnvelope
    String tokenEndpointAuthMethod
    String authorizationEndpoint
    String tokenEndpoint
    String userinfoEndpoint
    String jwksUri
    String endSessionEndpoint
    String_list scopes
    String responseType
    Boolean usePkce
    DateTime metadataFetchedAt
    DateTime updatedAt
  }
  EntraIdConfig {
    String providerId PK
    String tenantId FK
    enum_EntraTenancy tenancy
    String_list allowedTenantIds
    String cloudInstance
  }
  AzureB2CConfig {
    String providerId PK
    String tenantName
    String tenantId FK
    String policy
    String customDomain
  }
  EntraExternalIdConfig {
    String providerId PK
    String tenantSubdomain
    String tenantId FK
    String customDomain
  }
  ProviderClaimMapping {
    String id PK
    String providerId FK
    String sourceClaim
    String targetClaim
    DateTime createdAt
  }
  ProviderHealthCheck {
    String id PK
    String providerId FK
    enum_HealthStatus status
    Json checks
    Int durationMs
    String triggeredBy
    DateTime checkedAt
  }
  ApplicationIdentityProvider {
    String applicationId FK
    String providerId FK
    Boolean isDefault
    DateTime createdAt
  }
  FederatedIdentity {
    String id PK
    String providerId FK
    String upstreamSubject
    String email
    String displayName
    DateTime lastLoginAt
    DateTime createdAt
  }
  LocalAccount {
    String id PK
    String email UK
    String displayName
    String passwordHash
    enum_AccountStatus status
    Int failedAttempts
    DateTime lockedUntil
    DateTime passwordChangedAt
    String totpSecretEnc
    DateTime totpEnabledAt
    Int totpLastUsedStep
    DateTime createdAt
    DateTime updatedAt
  }
  LocalAccountRecoveryCode {
    String id PK
    String localAccountId FK
    String codeHash
    DateTime usedAt
    DateTime createdAt
  }
  Administrator {
    String id PK
    String email UK
    String displayName
    String subject UK
    enum_AdministratorStatus status
    DateTime lastLoginAt
    DateTime createdAt
    DateTime updatedAt
  }
  Role {
    String id PK
    String key UK
    String name
    String description
    Boolean system
    DateTime createdAt
  }
  Permission {
    String id PK
    String key UK
    String description
  }
  RolePermission {
    String roleId FK
    String permissionId FK
  }
  AdministratorRole {
    String administratorId FK
    String roleId FK
    DateTime grantedAt
  }
  AdminSession {
    String id PK
    String tokenHash UK
    String administratorId FK
    String hydraSid
    String ipAddress
    String userAgent
    DateTime createdAt
    DateTime lastSeenAt
    DateTime expiresAt
    DateTime revokedAt
  }
  AdminLoginTransaction {
    String id PK
    String codeVerifier
    String nonce
    String returnTo
    DateTime createdAt
    DateTime expiresAt
  }
  AuditLog {
    String id PK
    enum_ActorType actorType
    String actorId FK
    String actorEmail
    String action
    String targetType
    String targetId FK
    String targetName
    enum_AuditOutcome outcome
    Json details
    String ipAddress
    String userAgent
    String requestId FK
    DateTime createdAt
  }
  ConfigurationHistory {
    String id PK
    enum_ConfigEntityType entityType
    String entityId FK
    Int version
    Json snapshot
    String changeSummary
    String changedById FK
    String changedByEmail
    DateTime createdAt
  }
  AuthEvent {
    String id PK
    enum_AuthEventType type
    String clientId FK
    String providerId FK
    String subject
    String reason
    DateTime createdAt
  }
  TokenIssuanceStat {
    String clientId FK
    String grantType
    DateTime bucketStart
    Int count
    Int denied
  }
  PasswordHistory {
    Int id PK
    String username
    String password
    DateTime createdDate
    DateTime expiredDate
  }
  Administrator |o--o{ Application : createdBy
  Administrator ||--o{ AdminSession : administrator
  Administrator ||--o{ AdministratorRole : administrator
  ApiResource |o--o{ Scope : apiResource
  ApiResource ||--o{ ApplicationAudience : apiResource
  ApiResource ||--o{ ResourcePermission : apiResource
  Application ||--o{ ApplicationAudience : application
  Application ||--o{ ApplicationClaim : application
  Application ||--o{ ApplicationIdentityProvider : application
  Application ||--o{ ApplicationPermission : application
  Application ||--o{ ApplicationScope : application
  Application ||--o| OAuthClient : application
  IdentityProvider ||--o{ ApplicationIdentityProvider : provider
  IdentityProvider ||--o{ FederatedIdentity : provider
  IdentityProvider ||--o{ ProviderClaimMapping : provider
  IdentityProvider ||--o{ ProviderHealthCheck : provider
  IdentityProvider ||--o| AzureB2CConfig : provider
  IdentityProvider ||--o| EntraExternalIdConfig : provider
  IdentityProvider ||--o| EntraIdConfig : provider
  IdentityProvider ||--o| OidcProviderConfig : provider
  OAuthClient ||--o{ ClientCredential : oauthClient
  OAuthClient ||--o{ PostLogoutRedirectUri : oauthClient
  OAuthClient ||--o{ RedirectUri : oauthClient
  Permission ||--o{ RolePermission : permission
  ResourcePermission ||--o{ ApplicationPermission : permission
  Role ||--o{ AdministratorRole : role
  Role ||--o{ RolePermission : role
  Scope ||--o{ ApplicationScope : scope
  TokenPolicy |o--o{ Application : tokenPolicy

```
