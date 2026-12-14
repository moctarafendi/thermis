// Prisma implementation of the data-retention repository.
//
// Each batch is one DELETE of at most `limit` rows, picked by physical row id (ctid) from a
// sub-select that can use the table's date index. PostgreSQL has no DELETE ... LIMIT; this is the
// usual equivalent and works for every table, including TokenIssuanceStat's composite key.
// Table and column names are fixed in each statement, never taken from input.
import type { RetentionRepository } from "../../application/retention/ports.js";
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { RetainedTable } from "../../domain/retention/retention.js";
import type { Db } from "../../lib/prisma.js";
import { audit } from "./prisma-audit-log.js";

export class PrismaRetentionRepository implements RetentionRepository {
  constructor(private readonly db: Db) {}

  purgeBatch(table: RetainedTable, cutoff: Date, limit: number): Promise<number> {
    switch (table) {
      case "AuthEvent":
        return this.db.$executeRaw`
          DELETE FROM "AuthEvent" WHERE ctid = ANY(ARRAY(
            SELECT ctid FROM "AuthEvent" WHERE "createdAt" < ${cutoff} LIMIT ${limit}))`;
      case "AuditLog":
        return this.db.$executeRaw`
          DELETE FROM "AuditLog" WHERE ctid = ANY(ARRAY(
            SELECT ctid FROM "AuditLog" WHERE "createdAt" < ${cutoff} LIMIT ${limit}))`;
      case "ConfigurationHistory":
        // The newest version of every entity stays, however old: reconciliation compares Hydra
        // against it, restore re-applies it, and the next version number is counted from it.
        return this.db.$executeRaw`
          DELETE FROM "ConfigurationHistory" WHERE ctid = ANY(ARRAY(
            SELECT h.ctid FROM "ConfigurationHistory" h
            WHERE h."createdAt" < ${cutoff}
              AND EXISTS (
                SELECT 1 FROM "ConfigurationHistory" n
                WHERE n."entityType" = h."entityType" AND n."entityId" = h."entityId" AND n."version" > h."version")
            LIMIT ${limit}))`;
      case "TokenIssuanceStat":
        return this.db.$executeRaw`
          DELETE FROM "TokenIssuanceStat" WHERE ctid = ANY(ARRAY(
            SELECT ctid FROM "TokenIssuanceStat" WHERE "bucketStart" < ${cutoff} LIMIT ${limit}))`;
      case "ProviderHealthCheck":
        return this.db.$executeRaw`
          DELETE FROM "ProviderHealthCheck" WHERE ctid = ANY(ARRAY(
            SELECT ctid FROM "ProviderHealthCheck" WHERE "checkedAt" < ${cutoff} LIMIT ${limit}))`;
      case "AdminSession":
        // Counted from the end of the session (expiry or revocation), not from its start.
        return this.db.$executeRaw`
          DELETE FROM "AdminSession" WHERE ctid = ANY(ARRAY(
            SELECT ctid FROM "AdminSession" WHERE "expiresAt" < ${cutoff} OR "revokedAt" < ${cutoff} LIMIT ${limit}))`;
    }
  }

  audit(actor: Actor, entry: AuditEntry): Promise<void> {
    return audit(this.db, actor, entry);
  }
}
