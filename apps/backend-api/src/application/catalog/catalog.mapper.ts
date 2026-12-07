// Mapping between the API DTOs, the domain model and the stored columns. No I/O here.
import type { AccessTokenStrategy, ApiResourceDto, ScopeDto, TokenPolicyDto } from "@thermis/shared";
import type { ApiResourceListItem, ScopeListItem, TokenPolicyWithUsage } from "../../domain/catalog/catalog.js";
import type { ApiResourceColumns, PermissionColumns, ScopeColumns, TokenPolicyColumns } from "./ports.js";
import type { ApiResourceData, PermissionData, ScopeData, TokenPolicyData } from "./types.js";

export function toScopeColumns(i: ScopeData): ScopeColumns {
  return {
    name: i.name,
    displayName: i.displayName,
    description: i.description || null,
    kind: i.kind,
    apiResourceId: i.apiResourceId ?? null,
    claims: i.claims,
    showInConsent: i.showInConsent,
  };
}

export function toApiResourceColumns(i: ApiResourceData): ApiResourceColumns {
  return { name: i.name, audience: i.audience, description: i.description || null, enabled: i.enabled };
}

export function toPermissionColumns(resourceId: string, i: PermissionData): PermissionColumns {
  return { apiResourceId: resourceId, name: i.name, description: i.description || null };
}

export function toTokenPolicyColumns(i: TokenPolicyData): TokenPolicyColumns {
  return {
    name: i.name,
    description: i.description || null,
    accessTokenTtl: i.accessTokenTtl,
    idTokenTtl: i.idTokenTtl,
    refreshTokenTtl: i.refreshTokenTtl,
    clientCredentialsTtl: i.clientCredentialsTtl,
    issueRefreshToken: i.issueRefreshToken,
    accessTokenStrategy: i.accessTokenStrategy,
  };
}

export function toScopeDto(s: ScopeListItem): ScopeDto {
  return {
    id: s.id,
    name: s.name,
    displayName: s.displayName,
    description: s.description ?? "",
    kind: s.kind,
    apiResourceId: s.apiResourceId,
    apiResourceName: s.apiResourceName,
    claims: s.claims,
    system: s.system,
    showInConsent: s.showInConsent,
    applicationCount: s.applicationCount,
  };
}

export function toApiResourceDto(r: ApiResourceListItem): ApiResourceDto {
  return {
    id: r.id,
    name: r.name,
    audience: r.audience,
    description: r.description ?? "",
    enabled: r.enabled,
    scopes: r.scopes,
    permissions: r.permissions.map((p) => ({ id: p.id, name: p.name, description: p.description ?? "" })),
    applicationCount: r.applicationCount,
  };
}

export function toTokenPolicyDto(p: TokenPolicyWithUsage): TokenPolicyDto {
  return {
    id: p.id,
    name: p.name,
    description: p.description ?? "",
    accessTokenTtl: p.accessTokenTtl,
    idTokenTtl: p.idTokenTtl,
    refreshTokenTtl: p.refreshTokenTtl,
    clientCredentialsTtl: p.clientCredentialsTtl,
    issueRefreshToken: p.issueRefreshToken,
    accessTokenStrategy: p.accessTokenStrategy as AccessTokenStrategy,
    system: p.system,
    applicationCount: p.applicationCount,
  };
}
