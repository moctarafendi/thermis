import type { AuditTrail } from "../../application/common/ports.js";
import type { Actor } from "../../context.js";
import type { Db } from "../../lib/prisma.js";
import { audit, auditFailure, type AuditEntry } from "./prisma-audit-log.js";

/** Writes audit records outside any transaction (failure records thus survive the rollback). */
export class PrismaAuditTrail implements AuditTrail {
  constructor(private readonly db: Db) {}

  record(actor: Actor, entry: AuditEntry): Promise<void> {
    return audit(this.db, actor, entry);
  }

  recordFailure(actor: Actor, entry: AuditEntry, error: unknown): Promise<void> {
    return auditFailure(this.db, actor, entry, error);
  }
}
