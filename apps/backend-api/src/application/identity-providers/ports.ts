// Contracts the identity-provider use cases depend on. Implementations: src/infrastructure,
// wired in src/composition-root.ts.
import type { DiscoveredMetadata, HealthStatus, IdentityProviderData, ProviderCheck } from "@thermis/shared";
import type { DiscoveryResult, SafeFetchOptions } from "@thermis/server-kit";
import type { Actor } from "../../context.js";
import type { IdentityProvider, IdentityProviderListItem } from "../../domain/identity-providers/identity-provider.js";
import type { AdapterSettings, ProviderAdapter } from "../../domain/identity-providers/provider-adapters.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { ConfigurationHistoryEntry } from "../common/ports.js";

export type { DiscoveryResult, SafeFetchOptions };
export type { SecretVault } from "../../security/vault.js";

/** Configuration of the module (≈ IOptions<IdentityProviderOptions>). */
export interface IdentityProviderOptions {
  /** Public URL of the login app; upstream providers redirect to {url}/federation/callback/{slug}. */
  authAppPublicUrl: string;
  adapters: AdapterSettings;
}

/** Provider columns written on create/update. */
export interface ProviderColumns {
  name: string;
  type: IdentityProviderData["type"];
  description: string | null;
  tenant: string | null;
  status: IdentityProviderData["status"];
  loginButtonLabel: string | null;
  displayOrder: number;
  trustEmail: boolean;
  userLookupEnabled: boolean;
  passwordResetUrl: string | null;
  changePasswordUrl: string | null;
}

/** OIDC relying-party columns (everything except the client secret). */
export interface OidcColumns {
  issuer: string;
  discoveryUrl: string | null;
  clientId: string;
  tokenEndpointAuthMethod: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string | null;
  jwksUri: string;
  endSessionEndpoint: string | null;
  scopes: string[];
  responseType: string;
  usePkce: boolean;
  metadataFetchedAt: Date;
}

/** What to do with the stored client secret on update. */
export type SecretChange = { kind: "set"; envelope: string } | { kind: "clear" } | { kind: "keep" };

/** Microsoft-specific settings stored next to the OIDC configuration. */
export type TypeConfig =
  | {
      kind: "entraId";
      data: { tenantId: string; tenancy: "SINGLE_TENANT" | "MULTI_TENANT"; allowedTenantIds: string[]; cloudInstance: string };
    }
  | { kind: "azureB2c"; data: { tenantName: string; tenantId: string; policy: string; customDomain: string | null } }
  | { kind: "externalId"; data: { tenantSubdomain: string; tenantId: string; customDomain: string | null } };

export interface IdentityProviderRepository {
  list(): Promise<IdentityProviderListItem[]>;
  findById(id: string): Promise<IdentityProvider | null>;
  /** Newest first, at most 100 entries. */
  findHistory(providerId: string): Promise<ConfigurationHistoryEntry[]>;
  localProviderExists(): Promise<boolean>;
  slugExists(slug: string): Promise<boolean>;
  /** Up to `limit` e-mail domains mapped to the provider. */
  findOwnedDomains(providerId: string, limit: number): Promise<string[]>;
  countLocalAccounts(now: Date): Promise<{ active: number; locked: number }>;
  inTransaction<T>(work: (uow: IdentityProviderUnitOfWork) => Promise<T>): Promise<T>;
}

export interface IdentityProviderUnitOfWork {
  createProvider(id: string, slug: string, columns: ProviderColumns): Promise<void>;
  /** Optimistic locking: updates and increments the version only if it still equals `expectedVersion`. */
  updateProviderIfVersion(id: string, expectedVersion: number, columns: ProviderColumns & { slug?: string }): Promise<boolean>;
  replaceClaimMappings(providerId: string, mappings: { sourceClaim: string; targetClaim: string }[]): Promise<void>;
  createOidcConfig(providerId: string, config: OidcColumns, clientSecretEnvelope: string | null): Promise<void>;
  updateOidcConfig(providerId: string, config: OidcColumns, secret: SecretChange): Promise<void>;
  upsertTypeConfig(providerId: string, config: TypeConfig): Promise<void>;
  /** Stores the check and updates the provider's health status. */
  recordHealthCheck(
    providerId: string,
    result: { status: HealthStatus; checks: ProviderCheck[]; durationMs: number },
    triggeredBy: string | null,
  ): Promise<{ id: string; checkedAt: Date }>;
  deleteProvider(id: string): Promise<void>;
  recordHistory(actor: Actor, providerId: string, snapshot: unknown, changeSummary: string): Promise<void>;
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}

/**
 * Talks to upstream OpenID providers through the SSRF-guarded fetcher: discovery and the
 * connectivity checks behind the "Test" button.
 */
export interface OidcProviderProbe {
  discover(adapter: ProviderAdapter): Promise<DiscoveryResult>;
  /** Validates metadata that was not fetched (manual configuration). `checks` are prepended to the result. */
  validate(raw: Record<string, unknown>, adapter: ProviderAdapter, checks?: ProviderCheck[]): DiscoveryResult;
  checkTls(url: string, fetchOptions: SafeFetchOptions): Promise<ProviderCheck>;
  checkJwks(jwksUri: string, fetchOptions: SafeFetchOptions): Promise<ProviderCheck>;
  checkClientCredentials(
    tokenEndpoint: string,
    clientId: string,
    clientSecret: string | null,
    authMethod: string,
    callbackUrl: string,
    fetchOptions: SafeFetchOptions,
  ): Promise<ProviderCheck>;
  checkScopes(configured: string[], supported: string[]): ProviderCheck;
  /** What the outbound proxy policy will do for this URL, for logs. Never includes credentials. */
  describeOutbound(url: string, fetchOptions: SafeFetchOptions): Record<string, unknown>;
}

export type { DiscoveredMetadata };
