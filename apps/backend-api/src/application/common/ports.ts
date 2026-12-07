// Contracts shared by every module's use cases.
import type { Logger } from "pino";
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../modules/audit/audit.service.js";

export type { AuditEntry };

/** Audit records written outside a transaction, e.g. for failed operations. */
export interface AuditTrail {
  /** Best effort: never throws, so the original error is what reaches the caller. */
  recordFailure(actor: Actor, entry: AuditEntry, error: unknown): Promise<void>;
}

export type ErrorLogger = Pick<Logger, "error">;
