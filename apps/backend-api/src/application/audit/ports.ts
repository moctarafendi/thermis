// Contracts the audit-log search depends on (≈ Thermis.Application/Audit/Interfaces).
import type { auditQuerySchema } from "@thermis/shared";
import type { z } from "zod";
import type { AuditLogRecord } from "../../domain/audit/audit-entry.js";

/** Validated query string of GET /api/audit-logs. */
export type AuditLogQuery = z.output<typeof auditQuerySchema>;

export interface AuditLogRepository {
  /**
   * Matching records, newest first, for one page. Filters: exact action/targetType/targetId/actorId,
   * createdAt within [from, to], and `q` as a case-insensitive "contains" on actor e-mail, target
   * name or action. `total` counts all matches (same snapshot as the page).
   */
  search(query: AuditLogQuery): Promise<{ total: number; rows: AuditLogRecord[] }>;
  /** Every action that occurs in the log, sorted. */
  listActions(): Promise<string[]>;
}
