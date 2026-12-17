// Mapping between the API DTOs, the domain model and the stored columns. No I/O here.
import type {
  DiscoveredMetadata,
  IdentityProviderData,
  IdentityProviderDetail,
  IdentityProviderSummary,
  ProviderCheck,
} from "@thermis/shared";
import type { IdentityProvider, IdentityProviderListItem } from "../../domain/identity-providers/identity-provider.js";
import { authMethodOf, type OidcProviderData } from "../../domain/identity-providers/identity-provider.rules.js";
import { providerAuthority } from "../../domain/identity-providers/provider-adapters.js";
import type { OidcColumns, ProviderColumns, TypeConfig } from "./ports.js";

export function toProviderColumns(input: IdentityProviderData): ProviderColumns {
  return {
    name: input.name,
    type: input.type,
    description: input.description || null,
    tenant: input.tenant || null,
    status: input.status,
    loginButtonLabel: input.loginButtonLabel || null,
    displayOrder: input.displayOrder,
    trustEmail: input.trustEmail,
    userLookupEnabled: input.userLookupEnabled,
    passwordResetUrl: input.passwordResetUrl || null,
    changePasswordUrl: input.changePasswordUrl || null,
  };
}

export function toOidcColumns(input: OidcProviderData, md: DiscoveredMetadata): OidcColumns {
  return {
    issuer: md.issuer,
    discoveryUrl: md.discoveryUrl || null,
    clientId: input.clientId,
    tokenEndpointAuthMethod: authMethodOf(input),
    authorizationEndpoint: md.authorizationEndpoint,
    tokenEndpoint: md.tokenEndpoint,
    userinfoEndpoint: md.userinfoEndpoint,
    jwksUri: md.jwksUri,
    endSessionEndpoint: md.endSessionEndpoint,
    scopes: input.scopes,
    responseType: "code",
    usePkce: input.type === "GENERIC_OIDC" ? input.usePkce : true,
    metadataFetchedAt: new Date(),
  };
}

/** Microsoft-specific settings for the input, or null for a generic provider. */
export function toTypeConfig(input: OidcProviderData): TypeConfig | null {
  switch (input.type) {
    case "ENTRA_ID":
      return {
        kind: "entraId",
        data: {
          tenantId: input.tenantId,
          tenancy: input.tenancy,
          allowedTenantIds: input.allowedTenantIds.map((t) => t.toLowerCase()),
          cloudInstance: input.cloudInstance,
        },
      };
    case "AZURE_AD_B2C":
      return {
        kind: "azureB2c",
        data: { tenantName: input.tenantName, tenantId: input.tenantId, policy: input.policy, customDomain: input.customDomain || null },
      };
    case "ENTRA_EXTERNAL_ID":
      return {
        kind: "externalId",
        data: { tenantSubdomain: input.tenantSubdomain, tenantId: input.tenantId, customDomain: input.customDomain || null },
      };
    default:
      return null;
  }
}

export function toProviderSummary(p: IdentityProviderListItem): IdentityProviderSummary {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    type: p.type,
    tenant: p.tenant ?? "",
    status: p.status,
    healthStatus: p.healthStatus,
    lastHealthCheckAt: p.lastHealthCheckAt?.toISOString() ?? null,
    issuer: p.oidc?.issuer ?? null,
    applicationCount: p._count.applications,
    updatedAt: p.updatedAt.toISOString(),
  };
}

/** Detail view. Never contains the client secret, only whether one is stored. */
export function toProviderDetail(p: IdentityProvider, callbackUrl: string): IdentityProviderDetail {
  const authority = providerAuthority(p) ?? "";
  return {
    id: p.id,
    version: p.version,
    name: p.name,
    slug: p.slug,
    type: p.type,
    tenant: p.tenant ?? "",
    status: p.status,
    healthStatus: p.healthStatus,
    lastHealthCheckAt: p.lastHealthCheckAt?.toISOString() ?? null,
    issuer: p.oidc?.issuer ?? null,
    applicationCount: p.applications.length,
    updatedAt: p.updatedAt.toISOString(),
    description: p.description ?? "",
    loginButtonLabel: p.loginButtonLabel ?? "",
    displayOrder: p.displayOrder,
    trustEmail: p.trustEmail,
    userLookupEnabled: p.userLookupEnabled,
    passwordResetUrl: p.passwordResetUrl ?? "",
    changePasswordUrl: p.changePasswordUrl ?? "",
    callbackUrl,
    oidc: p.oidc
      ? {
          issuer: p.oidc.issuer,
          discoveryUrl: p.oidc.discoveryUrl,
          clientId: p.oidc.clientId,
          hasClientSecret: !!p.oidc.clientSecretEnvelope,
          tokenEndpointAuthMethod: p.oidc.tokenEndpointAuthMethod,
          authorizationEndpoint: p.oidc.authorizationEndpoint,
          tokenEndpoint: p.oidc.tokenEndpoint,
          userinfoEndpoint: p.oidc.userinfoEndpoint,
          jwksUri: p.oidc.jwksUri,
          endSessionEndpoint: p.oidc.endSessionEndpoint,
          scopes: p.oidc.scopes,
          responseType: p.oidc.responseType,
          usePkce: p.oidc.usePkce,
          metadataFetchedAt: p.oidc.metadataFetchedAt?.toISOString() ?? null,
        }
      : null,
    entraId: p.entraId
      ? {
          tenantId: p.entraId.tenantId,
          tenancy: p.entraId.tenancy,
          allowedTenantIds: p.entraId.allowedTenantIds,
          cloudInstance: p.entraId.cloudInstance,
          authority,
        }
      : null,
    azureB2c: p.azureB2c
      ? {
          tenantName: p.azureB2c.tenantName,
          tenantId: p.azureB2c.tenantId,
          policy: p.azureB2c.policy,
          customDomain: p.azureB2c.customDomain ?? "",
          authority,
        }
      : null,
    externalId: p.externalId
      ? {
          tenantSubdomain: p.externalId.tenantSubdomain,
          tenantId: p.externalId.tenantId,
          customDomain: p.externalId.customDomain ?? "",
          authority,
        }
      : null,
    claimMappings: p.claimMappings.map((m) => ({ sourceClaim: m.sourceClaim, targetClaim: m.targetClaim })),
    applications: p.applications.map((a) => a.application),
    recentChecks: p.healthChecks.map((h) => ({
      id: h.id,
      status: h.status,
      checks: h.checks as ProviderCheck[],
      durationMs: h.durationMs,
      checkedAt: h.checkedAt.toISOString(),
    })),
  };
}
