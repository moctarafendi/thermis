// Business rules for identity providers. Pure functions: no database, network or logging.
import type { DiscoveredMetadata, HealthStatus, IdentityProviderData, ProviderCheck } from "@thermis/shared";
import { AppError } from "../../lib/errors.js";
import type { IdentityProvider, OidcConfig } from "./identity-provider.js";

/** Provider input of every type except LOCAL (they all speak OIDC). */
export type OidcProviderData = Exclude<IdentityProviderData, { type: "LOCAL" }>;
export type GenericOidcData = Extract<IdentityProviderData, { type: "GENERIC_OIDC" }>;

/** Checks that a new provider may be created. `localExists`: a LOCAL provider is already configured. */
export function assertCanCreate(input: IdentityProviderData, localExists: boolean): void {
  if (input.type === "LOCAL" && localExists) {
    throw AppError.conflict("A Local Identity provider already exists");
  }
  if (input.type !== "LOCAL" && input.type !== "GENERIC_OIDC" && !input.clientSecret) {
    throw AppError.validation([{ path: "clientSecret", message: "Client secret is required" }]);
  }
  if (input.type === "GENERIC_OIDC" && input.tokenEndpointAuthMethod !== "none" && !input.clientSecret) {
    throw AppError.validation([{ path: "clientSecret", message: "Client secret is required for this authentication method" }]);
  }
}

/** Version and type checks for an update. The slug check needs the database (see `isSlugChange`). */
export function assertCanUpdate(existing: IdentityProvider, input: IdentityProviderData, expectedVersion: number): void {
  if (existing.version !== expectedVersion) throw AppError.versionConflict();
  if (existing.type !== input.type) throw AppError.validation([{ path: "type", message: "The provider type cannot be changed" }]);
}

/** True when the update asks for a different slug (which must then be unused). */
export function isSlugChange(existing: IdentityProvider, input: IdentityProviderData): input is IdentityProviderData & { slug: string } {
  return !!input.slug && input.slug !== existing.slug;
}

export function slugInUseError(): AppError {
  return AppError.validation([{ path: "slug", message: "Slug already in use" }]);
}

/** A provider can only be deleted when no application and no e-mail domain uses it. */
export function assertCanDelete(p: IdentityProvider, ownedDomains: string[]): void {
  if (p.applications.length) {
    throw AppError.conflict(
      `Provider is assigned to ${p.applications.length} application(s): ${p.applications
        .map((a) => a.application.name)
        .slice(0, 5)
        .join(", ")}. Unassign it first.`,
    );
  }
  if (ownedDomains.length) {
    throw AppError.conflict(`Provider owns e-mail domains (${ownedDomains.join(", ")}). Remove or remap them first.`);
  }
}

/** URL-safe slug from a display name, e.g. "Contoso AD" → "contoso-ad". */
export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
}

/** Slug candidates tried in order when the preferred one is taken: root, root-2, root-3, ... */
export function slugCandidates(base: string, count = 50): string[] {
  const root = base || "provider";
  return Array.from({ length: count }, (_, i) => (i === 0 ? root : `${root.slice(0, 45)}-${i + 1}`));
}

/** Last-resort slug when every candidate is taken. */
export function fallbackSlug(base: string, random: string): string {
  return `${(base || "provider").slice(0, 40)}-${random}`;
}

/** Where the upstream provider redirects back to the login app. */
export function callbackUrl(authAppPublicUrl: string, slug: string): string {
  return `${authAppPublicUrl.replace(/\/$/, "")}/federation/callback/${slug}`;
}

/** Overall health: any failed check = UNHEALTHY, any warning = DEGRADED. */
export function overallHealth(checks: ProviderCheck[]): HealthStatus {
  if (checks.some((c) => c.status === "fail")) return "UNHEALTHY";
  if (checks.some((c) => c.status === "warn")) return "DEGRADED";
  return "HEALTHY";
}

/** Health checks of the built-in local account store. */
export function localStoreChecks(activeAccounts: number, lockedAccounts: number): ProviderCheck[] {
  return [
    { id: "store", label: "Local identity store", status: "pass", detail: "Database reachable" },
    {
      id: "accounts",
      label: "Active accounts",
      status: activeAccounts > 0 ? "pass" : "warn",
      detail: `${activeAccounts} active, ${lockedAccounts} temporarily locked`,
    },
  ];
}

/** Scope check for a manual configuration, where the provider does not advertise its scopes. */
export function manualScopesCheck(scopes: string[]): ProviderCheck {
  return { id: "scopes", label: "Required OIDC scopes", status: scopes.includes("openid") ? "pass" : "fail", detail: scopes.join(" ") };
}

/** Reported instead of discovery when the endpoints were entered manually. */
export const MANUAL_DISCOVERY_CHECK: ProviderCheck = {
  id: "discovery",
  label: "Discovery metadata",
  status: "warn",
  detail: "Manual configuration: discovery not used, provider capabilities not verified",
};

/** True when a generic provider is configured with manual endpoints instead of discovery. */
export function isManualInput(input: OidcProviderData): input is GenericOidcData & { mode: "manual" } {
  return input.type === "GENERIC_OIDC" && input.mode === "manual";
}

/** Token endpoint auth method Thermis uses (Microsoft providers always use client_secret_post). */
export function authMethodOf(input: OidcProviderData): string {
  return input.type === "GENERIC_OIDC" ? input.tokenEndpointAuthMethod : "client_secret_post";
}

/** Manual endpoints are validated with the same rules as discovered metadata. */
export function manualMetadataRaw(input: GenericOidcData): Record<string, unknown> {
  return {
    issuer: input.issuer,
    authorization_endpoint: input.authorizationEndpoint,
    token_endpoint: input.tokenEndpoint,
    jwks_uri: input.jwksUri,
    userinfo_endpoint: input.userinfoEndpoint || undefined,
    end_session_endpoint: input.endSessionEndpoint || undefined,
    response_types_supported: ["code"],
    id_token_signing_alg_values_supported: ["RS256"],
    code_challenge_methods_supported: input.usePkce ? ["S256"] : [],
  };
}

/** Same as `manualMetadataRaw`, from a stored configuration. */
export function storedMetadataRaw(
  o: Pick<
    OidcConfig,
    "issuer" | "authorizationEndpoint" | "tokenEndpoint" | "jwksUri" | "userinfoEndpoint" | "endSessionEndpoint" | "usePkce"
  >,
) {
  return {
    issuer: o.issuer,
    authorization_endpoint: o.authorizationEndpoint,
    token_endpoint: o.tokenEndpoint,
    jwks_uri: o.jwksUri,
    userinfo_endpoint: o.userinfoEndpoint ?? undefined,
    end_session_endpoint: o.endSessionEndpoint ?? undefined,
    response_types_supported: ["code"],
    id_token_signing_alg_values_supported: ["RS256"],
    code_challenge_methods_supported: o.usePkce ? ["S256"] : [],
  };
}

/** Snapshot stored in the configuration history: the input without the secret, plus the metadata. */
export function configSnapshot(input: IdentityProviderData, md: DiscoveredMetadata | null) {
  const { clientSecret: _omit, ...rest } = input as IdentityProviderData & { clientSecret?: string };
  return { ...rest, metadata: md };
}

/**
 * Settings of a provider in one comparable shape, used to diff an update. Built both from the
 * stored provider (`settingsOf`) and from the new input (`settingsFromInput`) with the same
 * normalisation the columns are written with (empty string = null, tenant ids lowercase, claim
 * mappings ordered by target claim), so only real changes show up. The client secret is never
 * part of it; a replaced secret is reported separately (`SECRET_REPLACED_CHANGE`).
 */
export interface ProviderSettings {
  name: string;
  slug: string;
  description: string | null;
  tenant: string | null;
  status: string;
  loginButtonLabel: string | null;
  displayOrder: number;
  trustEmail: boolean;
  userLookupEnabled: boolean;
  passwordResetUrl: string | null;
  changePasswordUrl: string | null;
  claimMappings: { sourceClaim: string; targetClaim: string }[];
  client: { clientId: string; scopes: string[]; tokenEndpointAuthMethod: string; usePkce: boolean } | null;
  metadata: {
    issuer: string;
    discoveryUrl: string | null;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    userinfoEndpoint: string | null;
    jwksUri: string;
    endSessionEndpoint: string | null;
  } | null;
  entraId: { tenantId: string; tenancy: string; allowedTenantIds: string[]; cloudInstance: string } | null;
  azureB2c: { tenantName: string; tenantId: string; policy: string; customDomain: string | null } | null;
  externalId: { tenantSubdomain: string; tenantId: string; customDomain: string | null } | null;
}

const blank = (v: string | null | undefined) => v || null;
const sortedMappings = (m: readonly { sourceClaim: string; targetClaim: string }[]) =>
  m.map((x) => ({ sourceClaim: x.sourceClaim, targetClaim: x.targetClaim })).sort((a, b) => a.targetClaim.localeCompare(b.targetClaim));

/** Settings of the stored provider. */
export function settingsOf(p: IdentityProvider): ProviderSettings {
  const o = p.oidc;
  return {
    name: p.name,
    slug: p.slug,
    description: blank(p.description),
    tenant: blank(p.tenant),
    status: p.status,
    loginButtonLabel: blank(p.loginButtonLabel),
    displayOrder: p.displayOrder,
    trustEmail: p.trustEmail,
    userLookupEnabled: p.userLookupEnabled,
    passwordResetUrl: blank(p.passwordResetUrl),
    changePasswordUrl: blank(p.changePasswordUrl),
    claimMappings: sortedMappings(p.claimMappings),
    client: o ? { clientId: o.clientId, scopes: o.scopes, tokenEndpointAuthMethod: o.tokenEndpointAuthMethod, usePkce: o.usePkce } : null,
    metadata: o
      ? {
          issuer: o.issuer,
          discoveryUrl: blank(o.discoveryUrl),
          authorizationEndpoint: o.authorizationEndpoint,
          tokenEndpoint: o.tokenEndpoint,
          userinfoEndpoint: blank(o.userinfoEndpoint),
          jwksUri: o.jwksUri,
          endSessionEndpoint: blank(o.endSessionEndpoint),
        }
      : null,
    entraId: p.entraId
      ? {
          tenantId: p.entraId.tenantId,
          tenancy: p.entraId.tenancy,
          allowedTenantIds: p.entraId.allowedTenantIds,
          cloudInstance: p.entraId.cloudInstance,
        }
      : null,
    azureB2c: p.azureB2c
      ? {
          tenantName: p.azureB2c.tenantName,
          tenantId: p.azureB2c.tenantId,
          policy: p.azureB2c.policy,
          customDomain: blank(p.azureB2c.customDomain),
        }
      : null,
    externalId: p.externalId
      ? { tenantSubdomain: p.externalId.tenantSubdomain, tenantId: p.externalId.tenantId, customDomain: blank(p.externalId.customDomain) }
      : null,
  };
}

/**
 * Settings the update will store. `md` is the resolved metadata (null for LOCAL); `currentSlug`
 * is kept when the input does not name a slug.
 */
export function settingsFromInput(input: IdentityProviderData, md: DiscoveredMetadata | null, currentSlug: string): ProviderSettings {
  const oidc = input.type === "LOCAL" ? null : input;
  return {
    name: input.name,
    slug: input.slug ?? currentSlug,
    description: blank(input.description),
    tenant: blank(input.tenant),
    status: input.status,
    loginButtonLabel: blank(input.loginButtonLabel),
    displayOrder: input.displayOrder,
    trustEmail: input.trustEmail,
    userLookupEnabled: input.userLookupEnabled,
    passwordResetUrl: blank(input.passwordResetUrl),
    changePasswordUrl: blank(input.changePasswordUrl),
    claimMappings: sortedMappings(input.claimMappings),
    client: oidc
      ? {
          clientId: oidc.clientId,
          scopes: oidc.scopes,
          tokenEndpointAuthMethod: authMethodOf(oidc),
          usePkce: oidc.type === "GENERIC_OIDC" ? oidc.usePkce : true,
        }
      : null,
    metadata:
      oidc && md
        ? {
            issuer: md.issuer,
            discoveryUrl: blank(md.discoveryUrl),
            authorizationEndpoint: md.authorizationEndpoint,
            tokenEndpoint: md.tokenEndpoint,
            userinfoEndpoint: blank(md.userinfoEndpoint),
            jwksUri: md.jwksUri,
            endSessionEndpoint: blank(md.endSessionEndpoint),
          }
        : null,
    entraId:
      input.type === "ENTRA_ID"
        ? {
            tenantId: input.tenantId,
            tenancy: input.tenancy,
            allowedTenantIds: input.allowedTenantIds.map((t) => t.toLowerCase()),
            cloudInstance: input.cloudInstance,
          }
        : null,
    azureB2c:
      input.type === "AZURE_AD_B2C"
        ? { tenantName: input.tenantName, tenantId: input.tenantId, policy: input.policy, customDomain: blank(input.customDomain) }
        : null,
    externalId:
      input.type === "ENTRA_EXTERNAL_ID"
        ? { tenantSubdomain: input.tenantSubdomain, tenantId: input.tenantId, customDomain: blank(input.customDomain) }
        : null,
  };
}

/** History summary listing the changed top-level fields, e.g. "Updated name, status". */
export function summarizeProviderChanges(changes: { path: string }[]): string {
  return changes.length ? `Updated ${[...new Set(changes.map((c) => c.path.split(".")[0]))].join(", ")}` : "No effective changes";
}

/** Change entry for a replaced client secret (the value itself is never recorded). */
export const SECRET_REPLACED_CHANGE = { path: "clientSecret", from: "[REDACTED]", to: "[REDACTED] (replaced)" } as const;
