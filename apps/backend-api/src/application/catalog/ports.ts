// Contracts the catalog use cases depend on (≈ Thermis.Application/Catalog/Interfaces).
// One repository per aggregate, so each service sees only what it uses.
import type { ScopeKind } from "@thermis/shared";
import type { Actor } from "../../context.js";
import type {
  ApiResource,
  ApiResourceListItem,
  ApiResourceWithUsage,
  ResourcePermission,
  Scope,
  ScopeListItem,
  ScopeWithUsage,
  TokenPolicy,
  TokenPolicyWithApplications,
  TokenPolicyWithUsage,
} from "../../domain/catalog/catalog.js";
import type { AuditEntry } from "../common/ports.js";

/** Writes shared by every catalog unit of work. */
export interface CatalogUnitOfWork {
  /** Appends a configuration-history version of the entity this repository manages. */
  recordHistory(actor: Actor, entityId: string, snapshot: unknown, changeSummary: string): Promise<void>;
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}

/** Unit-of-work runner. Throws UniqueConstraintError when a unique column is already taken. */
export interface TransactionRunner<U> {
  inTransaction<T>(work: (uow: U) => Promise<T>): Promise<T>;
}

// ─────────────── scopes ───────────────

export interface ScopeColumns {
  name: string;
  displayName: string;
  description: string | null;
  kind: ScopeKind;
  apiResourceId: string | null;
  claims: string[];
  showInConsent: boolean;
}

export interface ScopeRepository extends TransactionRunner<ScopeUnitOfWork> {
  /** IDENTITY scopes first, then by name. */
  list(): Promise<ScopeListItem[]>;
  findById(id: string): Promise<ScopeWithUsage | null>;
  apiResourceExists(id: string): Promise<boolean>;
}

export interface ScopeUnitOfWork extends CatalogUnitOfWork {
  create(columns: ScopeColumns): Promise<Scope>;
  update(id: string, columns: ScopeColumns): Promise<Scope>;
  delete(id: string): Promise<void>;
}

// ─────────────── API resources & permissions ───────────────

export interface ApiResourceColumns {
  name: string;
  audience: string;
  description: string | null;
  enabled: boolean;
}

export interface PermissionColumns {
  apiResourceId: string;
  name: string;
  description: string | null;
}

export interface ApiResourceRepository extends TransactionRunner<ApiResourceUnitOfWork> {
  /** Sorted by name. */
  list(): Promise<ApiResourceListItem[]>;
  findById(id: string): Promise<ApiResourceWithUsage | null>;
  findPermission(resourceId: string, permissionId: string): Promise<ResourcePermission | null>;
}

export interface ApiResourceUnitOfWork extends CatalogUnitOfWork {
  create(columns: ApiResourceColumns): Promise<ApiResource>;
  update(id: string, columns: ApiResourceColumns): Promise<ApiResource>;
  /** Also removes the resource's permissions. */
  delete(id: string): Promise<void>;
  createPermission(columns: PermissionColumns): Promise<ResourcePermission>;
  deletePermission(id: string): Promise<void>;
}

// ─────────────── token policies ───────────────

export interface TokenPolicyColumns {
  name: string;
  description: string | null;
  accessTokenTtl: number;
  idTokenTtl: number;
  refreshTokenTtl: number;
  clientCredentialsTtl: number;
  issueRefreshToken: boolean;
  accessTokenStrategy: string;
}

export interface TokenPolicyRepository extends TransactionRunner<TokenPolicyUnitOfWork> {
  /** The system policy first, then by name. */
  list(): Promise<TokenPolicyWithUsage[]>;
  findById(id: string): Promise<TokenPolicyWithUsage | null>;
  findWithApplications(id: string): Promise<TokenPolicyWithApplications | null>;
}

export interface TokenPolicyUnitOfWork extends CatalogUnitOfWork {
  create(columns: TokenPolicyColumns): Promise<TokenPolicy>;
  update(id: string, columns: TokenPolicyColumns): Promise<TokenPolicy>;
  delete(id: string): Promise<void>;
}
