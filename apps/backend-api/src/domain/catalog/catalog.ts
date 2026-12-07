// Domain model of the catalog (≈ Thermis.Domain/Catalog): scopes, API resources with their
// permissions, and token policies. These are Thermis concepts; Hydra only knows the scope strings
// and audiences stored on each client. Plain types only; the stored rows are structurally compatible.
import type { ScopeKind } from "@thermis/shared";

export interface Scope {
  id: string;
  name: string;
  displayName: string;
  description: string | null;
  kind: ScopeKind;
  apiResourceId: string | null;
  /** IDENTITY scopes: user claims released into the ID token when granted. */
  claims: string[];
  /** Built-in OpenID Connect scope: cannot be renamed, change kind or be deleted. */
  system: boolean;
  showInConsent: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScopeWithUsage extends Scope {
  /** Applications allowed to request this scope. */
  applicationCount: number;
}

export interface ScopeListItem extends ScopeWithUsage {
  apiResourceName: string | null;
}

export interface ApiResource {
  id: string;
  name: string;
  /** OAuth2 `aud` value (Hydra client `audience` entry). */
  audience: string;
  description: string | null;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiResourceWithUsage extends ApiResource {
  /** Applications with this resource as an allowed audience. */
  applicationCount: number;
  scopeCount: number;
}

export interface ResourcePermission {
  id: string;
  apiResourceId: string;
  name: string;
  description: string | null;
  createdAt: Date;
}

export interface ApiResourceListItem extends ApiResource {
  scopes: { id: string; name: string }[];
  /** Sorted by name. */
  permissions: ResourcePermission[];
  applicationCount: number;
}

export interface TokenPolicy {
  id: string;
  name: string;
  description: string | null;
  /** Lifespans in seconds. */
  accessTokenTtl: number;
  idTokenTtl: number;
  refreshTokenTtl: number;
  clientCredentialsTtl: number;
  issueRefreshToken: boolean;
  /** "opaque" | "jwt" (Hydra per-client setting). */
  accessTokenStrategy: string;
  /** The default policy: cannot be deleted. */
  system: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface TokenPolicyWithUsage extends TokenPolicy {
  applicationCount: number;
}

export interface TokenPolicyWithApplications extends TokenPolicy {
  /** Applications using the policy (their Hydra lifespans change only when they are next saved). */
  applications: { id: string; name: string }[];
}
