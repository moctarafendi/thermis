// Prisma implementation of the audit-log search.
import type { AuditLogQuery, AuditLogRepository } from "../../application/audit/ports.js";
import type { AuditLogRecord } from "../../domain/audit/audit-entry.js";
import type { Db, Prisma } from "../../lib/prisma.js";

export function auditLogWhere(q: AuditLogQuery): Prisma.AuditLogWhereInput {
  return {
    ...(q.action ? { action: q.action } : {}),
    ...(q.targetType ? { targetType: q.targetType } : {}),
    ...(q.targetId ? { targetId: q.targetId } : {}),
    ...(q.actorId ? { actorId: q.actorId } : {}),
    ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } } : {}),
    ...(q.q
      ? {
          OR: [
            { actorEmail: { contains: q.q, mode: "insensitive" } },
            { targetName: { contains: q.q, mode: "insensitive" } },
            { action: { contains: q.q, mode: "insensitive" } },
          ],
        }
      : {}),
  };
}

export class PrismaAuditLogRepository implements AuditLogRepository {
  constructor(private readonly db: Db) {}

  async search(q: AuditLogQuery): Promise<{ total: number; rows: AuditLogRecord[] }> {
    const where = auditLogWhere(q);
    const [total, rows] = await this.db.$transaction([
      this.db.auditLog.count({ where }),
      this.db.auditLog.findMany({ where, orderBy: { createdAt: "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    ]);
    return { total, rows };
  }

  async listActions(): Promise<string[]> {
    const rows = await this.db.auditLog.findMany({ distinct: ["action"], select: { action: true }, orderBy: { action: "asc" } });
    return rows.map((r) => r.action);
  }
}
