import type { AuditTrail } from "../../application/applications/ports.js";
import type { Actor } from "../../context.js";
import type { Db } from "../../lib/prisma.js";
import { auditFailure, type AuditEntry } from "../../modules/audit/audit.service.js";

/** Writes failure audit records outside any transaction, so they survive the rollback. */
export class PrismaAuditTrail implements AuditTrail {
  constructor(private readonly db: Db) {}

  recordFailure(actor: Actor, entry: AuditEntry, error: unknown): Promise<void> {
    return auditFailure(this.db, actor, entry, error);
  }
}
