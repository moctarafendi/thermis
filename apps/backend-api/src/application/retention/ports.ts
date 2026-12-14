// Contracts the data-retention use case depends on (≈ Thermis.Application/Retention/Interfaces).
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { RetainedTable } from "../../domain/retention/retention.js";

export interface RetentionRepository {
  /**
   * Deletes at most `limit` rows of `table` older than `cutoff` and returns how many it deleted.
   * Rows older than the cutoff that must stay (the newest ConfigurationHistory version of every
   * entity) are never deleted.
   */
  purgeBatch(table: RetainedTable, cutoff: Date, limit: number): Promise<number>;
  /** Audit record outside any transaction. */
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}
