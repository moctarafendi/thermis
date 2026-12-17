// Contracts the administrator and local-account use cases depend on
// (≈ Thermis.Application/Administrators/Interfaces).
import type { RoleKey } from "@thermis/shared";
import type { Actor } from "../../context.js";
import type {
  Administrator,
  AdministratorStatus,
  AdministratorWithRoles,
  LocalAccount,
} from "../../domain/administrators/administrator.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";

export interface AdministratorRepository {
  /** Sorted by e-mail. */
  list(): Promise<AdministratorWithRoles[]>;
  findById(id: string): Promise<AdministratorWithRoles | null>;
  /** Throws UniqueConstraintError when the e-mail is taken. */
  inTransaction<T>(work: (uow: AdministratorUnitOfWork) => Promise<T>): Promise<T>;
}

export interface AdministratorUnitOfWork {
  /** New INVITED administrator with the given roles. */
  invite(email: string, displayName: string, roles: RoleKey[]): Promise<Administrator>;
  update(id: string, change: { displayName?: string; status?: AdministratorStatus }): Promise<void>;
  replaceRoles(id: string, roles: RoleKey[]): Promise<void>;
  /** Ends every session of the administrator that is not already revoked. */
  revokeOpenSessions(id: string, at: Date): Promise<void>;
  /** Roles and sessions go with it. */
  delete(id: string): Promise<void>;
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}

export interface LocalAccountRepository {
  /** Sorted by e-mail. */
  list(): Promise<LocalAccount[]>;
  /** Throws UniqueConstraintError when the e-mail is taken. */
  create(columns: { email: string; displayName: string; passwordHash: string }): Promise<LocalAccount>;
  /** New password, failed attempts and lock cleared. Null when the account cannot be updated. */
  setPassword(id: string, passwordHash: string, changedAt: Date): Promise<LocalAccount | null>;
  /** Failed attempts and lock cleared. Null when the account cannot be updated. */
  setStatus(id: string, status: "ACTIVE" | "DISABLED"): Promise<LocalAccount | null>;
  /** Audit record outside any transaction. */
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
}
