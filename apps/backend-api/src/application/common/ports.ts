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

/**
 * Tells the OIDC gateway's shared token cache that answers cached for a subject's or a client's
 * tokens are no longer valid (revocation markers, packages/server-kit token-cache-revocations.ts).
 * Called after Hydra revoked them. Never throws: false = not recorded (the gateway may then serve
 * cached answers until its cache TTL).
 */
export interface TokenCacheInvalidation {
  revokeSubject(subject: string): Promise<boolean>;
  revokeClient(clientId: string): Promise<boolean>;
}

export const noTokenCacheInvalidation: TokenCacheInvalidation = { revokeSubject: async () => true, revokeClient: async () => true };
