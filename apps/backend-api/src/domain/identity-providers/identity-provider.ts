// Domain model of an upstream identity provider (≈ Thermis.Domain/IdentityProviders).
// Plain types only; the Prisma query result is structurally compatible.
import type { EntraTenancy, HealthStatus, IdentityProviderType, ProviderStatus } from "@thermis/shared";

/** Relying-party configuration Thermis uses against an OIDC provider. */
export interface OidcConfig {
  issuer: string;
  /** Null for a generic provider configured manually (no discovery). */
  discoveryUrl: string | null;
  clientId: string;
  /** Client secret encrypted by the SecretVault; never the plaintext. */
  clientSecretEnvelope: string | null;
  tokenEndpointAuthMethod: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string | null;
  jwksUri: string;
  endSessionEndpoint: string | null;
  scopes: string[];
  responseType: string;
  usePkce: boolean;
  metadataFetchedAt: Date | null;
}

export interface EntraIdConfig {
  tenantId: string;
  tenancy: EntraTenancy;
  allowedTenantIds: string[];
  cloudInstance: string;
}

export interface AzureB2cConfig {
  tenantName: string;
  tenantId: string;
  policy: string;
  customDomain: string | null;
}

export interface ExternalIdConfig {
  tenantSubdomain: string;
  tenantId: string;
  customDomain: string | null;
}

export interface HealthCheckRecord {
  id: string;
  status: HealthStatus;
  /** ProviderCheck[] as stored. */
  checks: unknown;
  durationMs: number;
  checkedAt: Date;
}

/** An identity provider with its type-specific configuration. */
export interface IdentityProvider {
  id: string;
  version: number;
  name: string;
  slug: string;
  type: IdentityProviderType;
  description: string | null;
  tenant: string | null;
  status: ProviderStatus;
  loginButtonLabel: string | null;
  displayOrder: number;
  trustEmail: boolean;
  userLookupEnabled: boolean;
  passwordResetUrl: string | null;
  changePasswordUrl: string | null;
  healthStatus: HealthStatus;
  lastHealthCheckAt: Date | null;
  updatedAt: Date;
  oidc: OidcConfig | null;
  entraId: EntraIdConfig | null;
  azureB2c: AzureB2cConfig | null;
  externalId: ExternalIdConfig | null;
  /** Sorted by target claim. */
  claimMappings: { sourceClaim: string; targetClaim: string }[];
  /** Applications that may sign in with this provider. */
  applications: { application: { id: string; name: string } }[];
  /** Newest first, at most 10. */
  healthChecks: HealthCheckRecord[];
}

/** Row of the provider list. */
export interface IdentityProviderListItem {
  id: string;
  name: string;
  slug: string;
  type: IdentityProviderType;
  tenant: string | null;
  status: ProviderStatus;
  healthStatus: HealthStatus;
  lastHealthCheckAt: Date | null;
  updatedAt: Date;
  oidc: { issuer: string } | null;
  _count: { applications: number };
}
