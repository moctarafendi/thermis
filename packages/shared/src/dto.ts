import type {
  AccessTokenStrategy,
  ApplicationStatus,
  ApplicationType,
  AuthMethod,
  DeploymentEnvironment,
  DiscoveredMetadata,
  GrantType,
  HealthStatus,
  IdentityProviderType,
  Permission,
  ProviderCheck,
  ProviderStatus,
  RoleKey,
  SamlAttributeClaim,
  SamlNameIdFormat,
  ScopeKind,
} from "./index";

export interface Paginated<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    requestId?: string;
    details?: { path: string; message: string }[];
  };
}

export interface ProviderRef {
  id: string;
  name: string;
  type: IdentityProviderType;
}

export interface ApplicationSummary {
  id: string;
  name: string;
  clientId: string | null;
  type: ApplicationType;
  environment: DeploymentEnvironment;
  businessDomain: string;
  owner: string;
  status: ApplicationStatus;
  grantTypes: string[];
  identityProviders: ProviderRef[];
  createdAt: string;
  updatedAt: string;
}

export interface OidcEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  jwksUri: string;
  endSessionEndpoint: string;
  revocationEndpoint: string;
  /** Present when the OIDC gateway is in front of Hydra. */
  introspectionEndpoint?: string;
  /** TEMPORARY: Hydra-generated native paths, shown during the transition to /connect/*. Remove later. */
  legacy?: {
    authorizationEndpoint: string;
    tokenEndpoint: string;
    userinfoEndpoint: string;
    jwksUri: string;
    endSessionEndpoint: string;
    revocationEndpoint: string;
  };
  introspectionNote: string;
  discoveryUrl: string;
}

export interface CredentialMetadata {
  id: string;
  kind: "CLIENT_SECRET" | "PRIVATE_KEY_JWT";
  status: "ACTIVE" | "SUPERSEDED" | "REVOKED";
  jwksUri: string | null;
  keyIds: string[];
  createdAt: string;
  supersededAt: string | null;
}

export interface ApplicationDetail {
  id: string;
  version: number;
  status: ApplicationStatus;
  statusReason: string | null;
  /** True for the admin portal's own application, the only one that may use the local account provider. */
  isAdminPortal: boolean;
  general: {
    name: string;
    description: string;
    type: ApplicationType;
    owner: string;
    businessDomain: string;
    environment: DeploymentEnvironment;
    logoUrl: string;
  };
  oauth: {
    clientId: string | null;
    clientType: "PUBLIC" | "CONFIDENTIAL";
    tokenEndpointAuthMethod: AuthMethod;
    tokenEndpointAuthSigningAlg?: string;
    jwksUri: string;
    jwks?: { keys: Record<string, unknown>[] };
    grantTypes: GrantType[];
    responseTypes: string[];
    redirectUris: string[];
    postLogoutRedirectUris: string[];
    allowedCorsOrigins: string[];
    scopes: string[];
    audiences: string[]; // ApiResource ids
    audienceValues: string[];
    requireConsent: boolean;
    requirePkce: boolean;
  };
  identityProviders: { providerIds: string[]; defaultProviderId?: string; unknownDomainProviderId?: string; providers: ProviderRef[] };
  token: {
    tokenPolicyId?: string;
    tokenPolicyName?: string;
    accessTokenTtl?: number;
    idTokenTtl?: number;
    refreshTokenTtl?: number;
    issueRefreshToken?: boolean;
    accessTokenStrategy: AccessTokenStrategy;
    effective: { accessTokenTtl: number; idTokenTtl: number; refreshTokenTtl: number; clientCredentialsTtl: number };
    claims: { claimName: string; source: "STATIC" | "USER_CLAIM"; value: string; target: "ID_TOKEN" | "ACCESS_TOKEN" | "BOTH" }[];
  };
  permissions: { id: string; name: string; apiResourceName: string }[];
  credentials: CredentialMetadata[];
  sync: { status: "UNKNOWN" | "IN_SYNC" | "DRIFTED" | "MISSING_IN_HYDRA"; detail: string | null; lastSyncedAt: string | null };
  endpoints: OidcEndpoints;
  /** SAML applications only. */
  saml?: SamlApplicationDetail;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
}

/** Returned exactly once, after registration or rotation. */
export interface IssuedCredentials {
  application: ApplicationDetail;
  clientId: string;
  clientSecret: string | null;
  endpoints: OidcEndpoints;
}

export interface IdentityProviderSummary {
  id: string;
  name: string;
  slug: string;
  type: IdentityProviderType;
  tenant: string;
  status: ProviderStatus;
  healthStatus: HealthStatus;
  lastHealthCheckAt: string | null;
  issuer: string | null;
  applicationCount: number;
  updatedAt: string;
}

export interface IdentityProviderDetail extends IdentityProviderSummary {
  version: number;
  description: string;
  loginButtonLabel: string;
  displayOrder: number;
  trustEmail: boolean;
  userLookupEnabled: boolean;
  passwordResetUrl: string;
  changePasswordUrl: string;
  callbackUrl: string;
  /** Present for every type except LOCAL. Never includes the client secret. */
  oidc: {
    issuer: string;
    discoveryUrl: string | null;
    clientId: string;
    hasClientSecret: boolean;
    tokenEndpointAuthMethod: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    userinfoEndpoint: string | null;
    jwksUri: string;
    endSessionEndpoint: string | null;
    scopes: string[];
    responseType: string;
    usePkce: boolean;
    metadataFetchedAt: string | null;
  } | null;
  entraId: {
    tenantId: string;
    tenancy: "SINGLE_TENANT" | "MULTI_TENANT";
    allowedTenantIds: string[];
    cloudInstance: string;
    authority: string;
  } | null;
  azureB2c: { tenantName: string; tenantId: string; policy: string; customDomain: string; authority: string } | null;
  externalId: { tenantSubdomain: string; tenantId: string; customDomain: string; authority: string } | null;
  claimMappings: { sourceClaim: string; targetClaim: string }[];
  applications: { id: string; name: string }[];
  recentChecks: ProviderHealthResult[];
}

export interface ProviderHealthResult {
  id?: string;
  status: HealthStatus;
  checks: ProviderCheck[];
  durationMs: number;
  checkedAt: string;
}

export interface ScopeDto {
  id: string;
  name: string;
  displayName: string;
  description: string;
  kind: ScopeKind;
  apiResourceId: string | null;
  apiResourceName: string | null;
  claims: string[];
  system: boolean;
  showInConsent: boolean;
  applicationCount: number;
}

export interface ApiResourceDto {
  id: string;
  name: string;
  audience: string;
  description: string;
  enabled: boolean;
  scopes: { id: string; name: string }[];
  permissions: { id: string; name: string; description: string }[];
  applicationCount: number;
}

export interface TokenPolicyDto {
  id: string;
  name: string;
  description: string;
  accessTokenTtl: number;
  idTokenTtl: number;
  refreshTokenTtl: number;
  clientCredentialsTtl: number;
  issueRefreshToken: boolean;
  accessTokenStrategy: AccessTokenStrategy;
  system: boolean;
  applicationCount: number;
}

export interface CurrentAdmin {
  id: string;
  email: string;
  displayName: string;
  roles: RoleKey[];
  permissions: Permission[];
  csrfToken: string;
}

export interface AuditLogDto {
  id: string;
  actorType: "ADMIN" | "SYSTEM" | "SERVICE";
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  targetName: string | null;
  outcome: "SUCCESS" | "FAILURE";
  details: unknown;
  ipAddress: string | null;
  requestId: string | null;
  createdAt: string;
}

export interface ConfigHistoryDto {
  id: string;
  version: number;
  changeSummary: string | null;
  changedByEmail: string | null;
  createdAt: string;
  snapshot: unknown;
}

export interface DashboardDto {
  applications: { total: number; active: number; disabled: number; failed: number; byType: Record<string, number> };
  identityProviders: { total: number; active: number; byHealth: Record<string, number> };
  authentication: {
    last24h: { success: number; failure: number; rejected: number };
    series: { bucket: string; success: number; failure: number }[];
  };
  tokens: { last24h: number; denied24h: number; byGrantType: Record<string, number>; series: { bucket: string; count: number }[] };
  providerHealth: { id: string; name: string; type: IdentityProviderType; status: HealthStatus; lastHealthCheckAt: string | null }[];
  recentActivity: AuditLogDto[];
  hydra: { reachable: boolean; version: string | null; issuer: string | null };
}

/** One sign-in attempt (AuthEvent LOGIN_*), as listed behind the dashboard "Sign-ins" card. */
export type SignInOutcome = "success" | "failure" | "rejected";

export interface SignInEventDto {
  id: string;
  outcome: SignInOutcome;
  createdAt: string;
  /** Hydra client id as recorded by the login app. */
  clientId: string | null;
  applicationId: string | null;
  applicationName: string | null;
  providerId: string | null;
  providerName: string | null;
  /** E-mail / subject the user tried to sign in with, when known. */
  subject: string | null;
  /** Why the attempt failed or was rejected; null for successful sign-ins. */
  reason: string | null;
}

export interface SignInEventsDto extends Paginated<SignInEventDto> {
  windowHours: number;
  /** Counts for the whole window (not only the current page), for the outcome tabs. */
  counts: { success: number; failure: number; rejected: number };
}

/**
 * Tokens issued behind the dashboard "Tokens issued" card. Hydra's token hook only records hourly
 * counters per application and grant type (no per-token records and no token material), so this is
 * the finest level of detail available.
 */
export interface TokenUsageDto {
  windowHours: number;
  total: number;
  denied: number;
  rows: {
    clientId: string;
    applicationId: string | null;
    applicationName: string | null;
    grantType: string;
    count: number;
    denied: number;
    lastBucket: string;
  }[];
  series: { bucket: string; count: number; denied: number }[];
}

export interface EmailDomainDto {
  id: string;
  domain: string;
  providerId: string;
  providerName: string;
  providerType: IdentityProviderType;
  providerStatus: ProviderStatus;
  groupLabel: string;
  isActive: boolean;
  description: string;
  updatedAt: string;
}

/** SAML settings of an application plus what was read from the SP metadata and our IdP addresses. */
export interface SamlApplicationDetail {
  metadataXml: string;
  nameIdFormat: SamlNameIdFormat;
  attributes: { name: string; claim: SamlAttributeClaim }[];
  requireSignedAuthnRequests: boolean;
  signResponse: boolean;
  /** From the SP metadata. */
  entityId: string;
  acsUrl: string;
  spSignsAuthnRequests: boolean;
  spWantsAssertionsSigned: boolean;
  spSigningCertificates: number;
  /** What to give the service provider (null when the SAML bridge is not configured in the API). */
  idp: { entityId: string; metadataUrl: string; ssoUrl: string } | null;
}

/** One SAML service provider as the SAML bridge reads it (internal API). */
export interface SamlServiceProviderConfig {
  applicationId: string;
  name: string;
  /** The bridge's OAuth client for this application. */
  clientId: string;
  entityId: string;
  acsUrl: string;
  metadataXml: string;
  nameIdFormat: SamlNameIdFormat;
  attributes: { name: string; claim: SamlAttributeClaim }[];
  requireSignedAuthnRequests: boolean;
  signResponse: boolean;
}

// ─────────────────────────── Administrators and local accounts ───────────────────────────

export type AdministratorStatus = "INVITED" | "ACTIVE" | "SUSPENDED";
export type LocalAccountStatus = "ACTIVE" | "LOCKED" | "DISABLED";

/** GET /administrators */
export interface AdministratorDto {
  id: string;
  email: string;
  displayName: string;
  status: AdministratorStatus;
  roles: RoleKey[];
  /** Signed in at least once (the invitation is bound to a Hydra subject). */
  linked: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

/** GET /administrators/roles */
export interface RoleDto {
  key: RoleKey;
  name: string;
  description: string;
  permissions: Permission[];
}

/** GET /administrators/local-accounts. Never includes the password hash. */
export interface LocalAccountDto {
  id: string;
  email: string;
  displayName: string;
  status: LocalAccountStatus;
  /** Locked right now (too many failed attempts and lockedUntil still in the future). */
  locked: boolean;
  failedAttempts: number;
  lockedUntil: string | null;
  /** TOTP second factor: confirmed ("ACTIVE") or not (yet) set up. */
  mfa: "ACTIVE" | "NOT_ENROLLED";
  passwordChangedAt: string;
  createdAt: string;
  updatedAt: string;
}

// ─────────────────────────── Security: keys, sessions, tokens ───────────────────────────

/** Public part of a Hydra signing key (private members are filtered out by the API). */
export interface PublicJwkDto {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  crv?: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
}

export interface SigningKeySetDto {
  set: string;
  keys: PublicJwkDto[];
}

/** GET /security/keys */
export interface SigningKeysDto {
  sets: SigningKeySetDto[];
  /** What Hydra publishes at jwksUri. */
  published: PublicJwkDto[];
  jwksUri: string;
}

/** GET /security/identities: one user known through an identity provider. */
export interface IdentityDto {
  /** == the Hydra subject. */
  subject: string;
  email: string | null;
  displayName: string | null;
  provider: string;
  providerType: string;
  lastLoginAt: string | null;
}

/** One Hydra consent session of a subject. */
export interface ConsentSessionDto {
  clientId: string | null;
  clientName: string | null;
  grantedScopes: string[];
  grantedAudience: string[];
  remember: boolean;
  rememberFor: number;
  handledAt: string | null;
}

/** GET /security/sessions?subject= */
export interface SubjectSessionsDto {
  subject: string;
  /** Null when the subject is not a Thermis identity. */
  identity: { email: string | null; displayName: string | null; provider: string; lastLoginAt: string | null } | null;
  sessions: ConsentSessionDto[];
}

// ─────────────────────────── Applications: activity, credentials ───────────────────────────

/** One sign-in event (AuthEvent) of an application. */
export interface AuthEventDto {
  id: string;
  type: string;
  subject: string | null;
  reason: string | null;
  createdAt: string;
}

/** GET /applications/:id/activity */
export interface ApplicationActivityDto {
  audit: AuditLogDto[];
  authentication: AuthEventDto[];
}

/** POST /applications/:id/rotate-secret */
export interface RotatedSecretDto {
  clientId: string;
  clientSecret: string;
}

/** PUT /token-policies/:id: applications to re-save so Hydra picks up the new lifespans. */
export interface AffectedApplicationsDto {
  affectedApplications: { id: string; name: string }[];
}

// ─────────────────────────── Identity providers, reconciliation, auth ───────────────────────────

/** POST /identity-providers/discover */
export interface ProviderDiscoveryDto {
  metadata: DiscoveredMetadata | null;
  checks: ProviderCheck[];
  authority: string;
  discoveryUrl: string;
}

/** POST /reconciliation/run */
export interface ReconciliationReportDto {
  checkedAt: string;
  inSync: number;
  drifted: { applicationId: string; name: string; clientId: string; fields: string[] }[];
  missingInHydra: { applicationId: string; name: string; clientId: string }[];
  orphanedInHydra: { clientId: string; clientName: string; applicationId: string | null }[];
  unmanagedInHydra: { clientId: string; clientName: string }[];
  staleProvisioning: { applicationId: string; name: string }[];
}

/** POST /auth/logout */
export interface LogoutDto {
  logoutUrl: string;
}
