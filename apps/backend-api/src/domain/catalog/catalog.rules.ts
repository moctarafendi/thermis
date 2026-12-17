// Business rules of the catalog. Pure functions: no database, network or logging.
import type { ScopeKind } from "@thermis/shared";
import { AppError } from "../../lib/errors.js";
import type { ApiResource, ApiResourceWithUsage, Scope, ScopeWithUsage, TokenPolicy, TokenPolicyWithUsage } from "./catalog.js";

// ─────────────── scopes ───────────────

/** Clients reference scopes by name, and built-in OIDC scopes are fixed. */
export function assertCanUpdateScope(existing: ScopeWithUsage, input: { name: string; kind: ScopeKind }): void {
  if (existing.name !== input.name && existing.applicationCount > 0) {
    throw AppError.conflict("A scope that is assigned to applications cannot be renamed (clients reference it by name)");
  }
  if (existing.system && (existing.name !== input.name || existing.kind !== input.kind)) {
    throw AppError.conflict("Built-in OpenID Connect scopes cannot be renamed or change kind");
  }
}

export function assertCanDeleteScope(s: ScopeWithUsage): void {
  if (s.system) throw AppError.conflict("Built-in OpenID Connect scopes cannot be deleted");
  if (s.applicationCount) throw AppError.conflict(`Scope is allowed for ${s.applicationCount} application(s); remove it from them first`);
}

export const unknownApiResourceError = () => AppError.validation([{ path: "apiResourceId", message: "Unknown API resource" }]);
export const scopeNameTakenError = (name: string) => AppError.conflict(`Scope '${name}' already exists`);

/** Stored scope in the shape of the input, for the audit diff of an update. */
export function scopeSnapshot(s: Scope) {
  return {
    name: s.name,
    displayName: s.displayName,
    description: s.description ?? "",
    kind: s.kind,
    apiResourceId: s.apiResourceId,
    claims: s.claims,
    showInConsent: s.showInConsent,
  };
}

// ─────────────── API resources & permissions ───────────────

/** The audience is part of the Hydra configuration of every application that uses the resource. */
export function assertCanUpdateResource(existing: ApiResourceWithUsage, input: { audience: string }): void {
  if (existing.audience !== input.audience && existing.applicationCount) {
    throw AppError.conflict("The audience of a resource assigned to applications cannot change (it is part of their Hydra configuration)");
  }
}

export function assertCanDeleteResource(r: ApiResourceWithUsage): void {
  if (r.applicationCount) throw AppError.conflict(`Resource is an allowed audience of ${r.applicationCount} application(s)`);
  if (r.scopeCount) throw AppError.conflict("Delete or reassign the resource's scopes first");
}

export const resourceTakenError = () => AppError.conflict("An API resource with this name or audience already exists");
export const permissionTakenError = (name: string) => AppError.conflict(`Permission '${name}' already exists on this resource`);

/** Stored resource in the shape of the input, for the audit diff of an update. */
export function resourceSnapshot(r: ApiResource) {
  return { name: r.name, audience: r.audience, description: r.description ?? "", enabled: r.enabled };
}

// ─────────────── token policies ───────────────

export function assertCanDeletePolicy(p: TokenPolicyWithUsage): void {
  if (p.system) throw AppError.conflict("The default token policy cannot be deleted");
  if (p.applicationCount) throw AppError.conflict(`Policy is used by ${p.applicationCount} application(s)`);
}

export const policyNameTakenError = (name: string) => AppError.conflict(`Token policy '${name}' already exists`);

/** Stored policy in the shape of the input, for the audit diff of an update. */
export function policySnapshot(p: TokenPolicy) {
  return {
    name: p.name,
    description: p.description ?? "",
    accessTokenTtl: p.accessTokenTtl,
    idTokenTtl: p.idTokenTtl,
    refreshTokenTtl: p.refreshTokenTtl,
    clientCredentialsTtl: p.clientCredentialsTtl,
    issueRefreshToken: p.issueRefreshToken,
    accessTokenStrategy: p.accessTokenStrategy,
  };
}
