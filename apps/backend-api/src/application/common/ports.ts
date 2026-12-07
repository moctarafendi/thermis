// Contracts shared by every module's use cases.
import type { Logger } from "pino";
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";

export type { AuditEntry };

/** Audit records written outside a transaction, e.g. for failed operations or Hydra-only actions. */
export interface AuditTrail {
  /** Records an event that has no database change of its own (e.g. a key rotated in Hydra). */
  record(actor: Actor, entry: AuditEntry): Promise<void>;
  /** Best effort: never throws, so the original error is what reaches the caller. */
  recordFailure(actor: Actor, entry: AuditEntry, error: unknown): Promise<void>;
}

export type ErrorLogger = Pick<Logger, "error">;
