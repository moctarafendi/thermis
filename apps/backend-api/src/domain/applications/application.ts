// Domain model of an application (≈ Thermis.Domain/Applications/Application.cs).
//
// Plain types only: no Prisma, Express or Hydra SDK imports. The persistence layer maps
// its rows onto these shapes (the Prisma query result is structurally compatible).
import type {
  ApplicationStatus,
  ApplicationType,
  DeploymentEnvironment,
  IdentityProviderType,
  ProviderStatus,
} from "@thermis/shared";

export type CredentialKind = "CLIENT_SECRET" | "PRIVATE_KEY_JWT";
export type CredentialStatus = "ACTIVE" | "SUPERSEDED" | "REVOKED";
export type ClaimSource = "STATIC" | "USER_CLAIM";
export type ClaimTarget = "ID_TOKEN" | "ACCESS_TOKEN" | "BOTH";
export type AccessTokenStrategy = "opaque" | "jwt";

/** Metadata about a client secret or key set. The secret itself is never stored by Thermis. */
export interface ClientCredential {
  id: string;
  kind: CredentialKind;
  status: CredentialStatus;
  jwksUri: string | null;
  keyIds: string[];
  createdAt: Date;
  supersededAt: Date | null;
}

/** Thermis' mirror of the Hydra OAuth client (Hydra stays the protocol source of truth). */
export interface OAuthClient {
  id: string;
  hydraClientId: string;
  tokenEndpointAuthMethod: string;
  grantTypes: string[];
  responseTypes: string[];
  accessTokenStrategy: string;
  skipConsent: boolean;
  configHash: string | null;
  lastSyncedAt: Date | null;
  redirectUris: { uri: string }[];
  postLogoutRedirectUris: { uri: string }[];
  /** Newest first. */
  credentials: ClientCredential[];
}

export interface TokenPolicy {
  id: string;
  name: string;
  accessTokenTtl: number;
  idTokenTtl: number;
  refreshTokenTtl: number;
  clientCredentialsTtl: number;
  issueRefreshToken: boolean;
  accessTokenStrategy: string;
}

export interface ApplicationClaim {
  claimName: string;
  source: ClaimSource;
  value: string;
  target: ClaimTarget;
}

export interface ProviderAssignment {
  providerId: string;
  isDefault: boolean;
  /** E-mail addresses of unregistered domains go to this provider (at most one per application). */
  isUnknownDomainFallback: boolean;
  provider: { id: string; name: string; type: IdentityProviderType };
}

/** SAML service provider settings of a SAML application (see domain/applications/saml.ts). */
export interface SamlServiceProvider {
  entityId: string;
  acsUrl: string;
  metadataXml: string;
  nameIdFormat: string;
  /** [{ name, claim }] as stored (JSON). */
  attributes: unknown;
  requireSignedAuthnRequests: boolean;
  signResponse: boolean;
}

/** An application with everything needed to show, edit or provision it. */
export interface Application {
  id: string;
  version: number;
  status: ApplicationStatus;
  statusReason: string | null;
  name: string;
  description: string | null;
  type: ApplicationType;
  owner: string;
  businessDomain: string;
  environment: DeploymentEnvironment;
  logoUrl: string | null;
  requirePkce: boolean;
  tokenPolicyId: string | null;
  accessTokenTtl: number | null;
  idTokenTtl: number | null;
  refreshTokenTtl: number | null;
  issueRefreshToken: boolean | null;
  createdAt: Date;
  updatedAt: Date;
  disabledAt: Date | null;
  oauthClient: OAuthClient | null;
  tokenPolicy: Omit<TokenPolicy, "id" | "issueRefreshToken" | "accessTokenStrategy"> | null;
  scopes: { scope: { name: string } }[];
  audiences: { apiResource: { id: string; audience: string } }[];
  identityProviders: ProviderAssignment[];
  permissions: { permission: { id: string; name: string; apiResource: { name: string } } }[];
  /** Sorted by claim name. */
  claims: ApplicationClaim[];
  /** SAML applications only. */
  samlServiceProvider: SamlServiceProvider | null;
}

/** Row of the application list. */
export interface ApplicationListItem {
  id: string;
  name: string;
  type: ApplicationType;
  environment: DeploymentEnvironment;
  businessDomain: string;
  owner: string;
  status: ApplicationStatus;
  createdAt: Date;
  updatedAt: Date;
  oauthClient: { hydraClientId: string; grantTypes: string[] } | null;
  identityProviders: { provider: { id: string; name: string; type: IdentityProviderType } }[];
}

/** Catalog entries referenced by an application's input, as found in the database. */
export interface CatalogReferences {
  scopes: { id: string; name: string; apiResource: { name: string; enabled: boolean } | null }[];
  apiResources: { id: string; name: string; audience: string; enabled: boolean }[];
  providers: { id: string; name: string; type: IdentityProviderType; status: ProviderStatus }[];
  /** The requested token policy, or the default (system) policy when none was requested. */
  tokenPolicy: TokenPolicy | null;
}

/** Token lifetimes and options after applying the token policy defaults. */
export interface EffectiveTokenSettings {
  accessTokenTtl: number;
  idTokenTtl: number;
  refreshTokenTtl: number;
  clientCredentialsTtl: number;
  issueRefreshToken: boolean;
  accessTokenStrategy: AccessTokenStrategy;
}

/** Validated references of an application input, ready to be persisted and sent to Hydra. */
export interface ResolvedReferences {
  scopeIds: string[];
  audienceIds: string[];
  audienceValues: string[];
  providerIds: string[];
  tokenPolicyId: string;
  token: EffectiveTokenSettings;
  /** SAML applications: what was read from the SP metadata. */
  saml?: { entityId: string; acsUrl: string };
}

/** A single field difference between two configurations. */
export interface ConfigChange {
  path: string;
}
