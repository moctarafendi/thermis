import { Router } from "express";
import type { DashboardDto } from "@thermis/shared";
import type { AppContext } from "../../context.js";
import { requirePermission } from "../../http/middleware.js";

export function dashboardRouter(ctx: AppContext): Router {
  const r = Router();
  r.get("/", requirePermission("dashboard:read"), async (_req, res) => {
    const since = new Date(Date.now() - 24 * 3600_000);
    const db = ctx.db;
    const [appsByStatus, appsByType, providers, authEvents, tokenStats, recent, hydraVersion] = await Promise.all([
      db.application.groupBy({ by: ["status"], _count: true }),
      db.application.groupBy({ by: ["type"], _count: true }),
      db.identityProvider.findMany({ select: { id: true, name: true, type: true, status: true, healthStatus: true, lastHealthCheckAt: true }, orderBy: { displayOrder: "asc" } }),
      db.$queryRaw<{ bucket: Date; type: string; n: bigint }[]>`
        SELECT date_trunc('hour', "createdAt") AS bucket, "type", count(*) AS n
        FROM "AuthEvent" WHERE "createdAt" >= ${since} GROUP BY 1, 2 ORDER BY 1`,
      db.tokenIssuanceStat.findMany({ where: { bucketStart: { gte: since } } }),
      db.auditLog.findMany({ orderBy: { createdAt: "desc" }, take: 10 }),
      ctx.hydra.version(),
    ]);
    let issuer: string | null = null;
    try {
      issuer = (await ctx.hydra.discovery()).issuer;
    } catch {
      /* Hydra public unreachable */
    }
    const count = (s: string) => appsByStatus.find((x) => x.status === s)?._count ?? 0;
    const hours = Array.from({ length: 24 }, (_, i) => {
      const d = new Date(Date.now() - (23 - i) * 3600_000);
      d.setUTCMinutes(0, 0, 0);
      return d.toISOString();
    });
    const authSeries = hours.map((bucket) => {
      const rows = authEvents.filter((e) => new Date(e.bucket).toISOString() === bucket);
      const n = (t: string) => Number(rows.find((x) => x.type === t)?.n ?? 0);
      return { bucket, success: n("LOGIN_SUCCESS"), failure: n("LOGIN_FAILURE") + n("LOGIN_REJECTED") };
    });
    const sumType = (t: string) => authEvents.filter((e) => e.type === t).reduce((a, e) => a + Number(e.n), 0);
    const byGrant: Record<string, number> = {};
    for (const s of tokenStats) byGrant[s.grantType] = (byGrant[s.grantType] ?? 0) + s.count;
    const body: DashboardDto = {
      applications: {
        total: appsByStatus.reduce((a, x) => a + x._count, 0),
        active: count("ACTIVE"),
        disabled: count("DISABLED"),
        failed: count("FAILED") + count("PROVISIONING"),
        byType: Object.fromEntries(appsByType.map((x) => [x.type, x._count])),
      },
      identityProviders: {
        total: providers.length,
        active: providers.filter((p) => p.status === "ACTIVE").length,
        byHealth: providers.reduce<Record<string, number>>((acc, p) => ({ ...acc, [p.healthStatus]: (acc[p.healthStatus] ?? 0) + 1 }), {}),
      },
      authentication: {
        last24h: { success: sumType("LOGIN_SUCCESS"), failure: sumType("LOGIN_FAILURE"), rejected: sumType("LOGIN_REJECTED") },
        series: authSeries,
      },
      tokens: {
        last24h: tokenStats.reduce((a, s) => a + s.count, 0),
        denied24h: tokenStats.reduce((a, s) => a + s.denied, 0),
        byGrantType: byGrant,
        series: hours.map((bucket) => ({ bucket, count: tokenStats.filter((s) => s.bucketStart.toISOString() === bucket).reduce((a, s) => a + s.count, 0) })),
      },
      providerHealth: providers.map((p) => ({ id: p.id, name: p.name, type: p.type, status: p.healthStatus, lastHealthCheckAt: p.lastHealthCheckAt?.toISOString() ?? null })),
      recentActivity: recent.map((a) => ({ ...a, createdAt: a.createdAt.toISOString() })),
      hydra: { reachable: hydraVersion !== null, version: hydraVersion, issuer },
    };
    res.json(body);
  });
  return r;
}
