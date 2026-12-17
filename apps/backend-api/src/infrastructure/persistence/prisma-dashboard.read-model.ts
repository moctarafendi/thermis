// Prisma implementation of the dashboard read model (read-only queries).
import type { DashboardReadModel, ProviderHealthRow, SignInEvent, SignInFilter } from "../../application/dashboard/ports.js";
import type { AuditLogRecord } from "../../domain/audit/audit-entry.js";
import { SIGN_IN_TYPES, type ApplicationRef, type HourlyEventCount, type TokenStat } from "../../domain/dashboard/dashboard.js";
import type { Db, Prisma } from "../../lib/prisma.js";

export class PrismaDashboardReadModel implements DashboardReadModel {
  constructor(private readonly db: Db) {}

  async applicationCounts() {
    const [byStatus, byType] = await Promise.all([
      this.db.application.groupBy({ by: ["status"], _count: true }),
      this.db.application.groupBy({ by: ["type"], _count: true }),
    ]);
    return {
      byStatus: byStatus.map((x) => ({ status: x.status, count: x._count })),
      byType: byType.map((x) => ({ type: x.type, count: x._count })),
    };
  }

  providers(): Promise<ProviderHealthRow[]> {
    return this.db.identityProvider.findMany({
      select: { id: true, name: true, type: true, status: true, healthStatus: true, lastHealthCheckAt: true },
      orderBy: { displayOrder: "asc" },
    });
  }

  async authEventsByHour(since: Date): Promise<HourlyEventCount[]> {
    const rows = await this.db.$queryRaw<{ bucket: Date; type: string; n: bigint }[]>`
      SELECT date_trunc('hour', "createdAt") AS bucket, "type", count(*) AS n
      FROM "AuthEvent" WHERE "createdAt" >= ${since} GROUP BY 1, 2 ORDER BY 1`;
    return rows.map((r) => ({ bucket: r.bucket, type: r.type, n: Number(r.n) }));
  }

  tokenStats(since: Date): Promise<TokenStat[]> {
    return this.db.tokenIssuanceStat.findMany({ where: { bucketStart: { gte: since } } });
  }

  recentAudit(take: number): Promise<AuditLogRecord[]> {
    return this.db.auditLog.findMany({ orderBy: { createdAt: "desc" }, take });
  }

  async signIns(f: SignInFilter): Promise<{ countsByType: { type: string; count: number }[]; total: number; rows: SignInEvent[] }> {
    const base: Prisma.AuthEventWhereInput = {
      createdAt: { gte: f.since },
      ...(f.q
        ? {
            OR: [
              { subject: { contains: f.q, mode: "insensitive" } },
              { reason: { contains: f.q, mode: "insensitive" } },
              { clientId: { contains: f.q, mode: "insensitive" } },
            ],
          }
        : {}),
    };
    const types = f.types as Prisma.EnumAuthEventTypeFilter["in"];
    const [grouped, total, rows] = await Promise.all([
      this.db.authEvent.groupBy({
        by: ["type"],
        where: { ...base, type: { in: SIGN_IN_TYPES as Prisma.EnumAuthEventTypeFilter["in"] } },
        _count: true,
      }),
      this.db.authEvent.count({ where: { ...base, type: { in: types } } }),
      this.db.authEvent.findMany({
        where: { ...base, type: { in: types } },
        orderBy: { createdAt: "desc" },
        skip: (f.page - 1) * f.pageSize,
        take: f.pageSize,
      }),
    ]);
    return { countsByType: grouped.map((g) => ({ type: g.type, count: g._count })), total, rows };
  }

  async applicationsByClient(clientIds: string[]): Promise<Map<string, ApplicationRef>> {
    if (!clientIds.length) return new Map();
    const clients = await this.db.oAuthClient.findMany({
      where: { hydraClientId: { in: clientIds } },
      select: { hydraClientId: true, application: { select: { id: true, name: true } } },
    });
    return new Map(clients.map((c) => [c.hydraClientId, c.application]));
  }

  async providerNames(providerIds: string[]): Promise<Map<string, string>> {
    if (!providerIds.length) return new Map();
    const providers = await this.db.identityProvider.findMany({ where: { id: { in: providerIds } }, select: { id: true, name: true } });
    return new Map(providers.map((p) => [p.id, p.name]));
  }
}
