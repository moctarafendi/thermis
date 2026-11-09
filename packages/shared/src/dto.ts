import type {
  AccessTokenStrategy,
  ApplicationStatus,
  ApplicationType,
  AuthMethod,
  DeploymentEnvironment,
  GrantType,
  HealthStatus,
  IdentityProviderType,
  Permission,
  ProviderCheck,
  ProviderStatus,
  RoleKey,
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
  identityProviders: { providerIds: string[]; defaultProviderId?: string; providers: ProviderRef[] };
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
  entraId: { tenantId: string; tenancy: "SINGLE_TENANT" | "MULTI_TENANT"; allowedTenantIds: string[]; cloudInstance: string; authority: string } | null;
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
  authentication: { last24h: { success: number; failure: number; rejected: number }; series: { bucket: string; success: number; failure: number }[] };
  tokens: { last24h: number; denied24h: number; byGrantType: Record<string, number>; series: { bucket: string; count: number }[] };
  providerHealth: { id: string; name: string; type: IdentityProviderType; status: HealthStatus; lastHealthCheckAt: string | null }[];
  recentActivity: AuditLogDto[];
  hydra: { reachable: boolean; version: string | null; issuer: string | null };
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
