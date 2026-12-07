// Audit model (≈ Thermis.Domain/Audit). Plain types and pure functions only.

/** One audit event as a use case describes it; the writer adds actor, request and time. */
export interface AuditEntry {
  /** e.g. application.created, client_secret.rotated */
  action: string;
  targetType: string;
  targetId?: string | null;
  targetName?: string | null;
  outcome?: "SUCCESS" | "FAILURE";
  /** Free-form; secrets are redacted before it is stored. */
  details?: unknown;
}

/** A stored audit event. */
export interface AuditLogRecord {
  id: string;
  actorType: "ADMIN" | "SYSTEM" | "SERVICE";
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  targetName: string | null;
  outcome: "SUCCESS" | "FAILURE";
  details: unknown;
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string | null;
  createdAt: Date;
}

/** Longest user agent kept on an audit record. */
export const MAX_USER_AGENT_LENGTH = 300;
/** Longest error message kept on a failure record. */
export const MAX_ERROR_LENGTH = 500;

/** The entry recorded when an operation failed: FAILURE outcome, with the error message added to the details. */
export function failureEntry(entry: AuditEntry, error: unknown): AuditEntry {
  return {
    ...entry,
    outcome: "FAILURE",
    details: { ...(entry.details as object | undefined), error: (error as Error)?.message?.slice(0, MAX_ERROR_LENGTH) },
  };
}
