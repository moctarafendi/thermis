import { Router } from "express";
import { signInEventsQuerySchema, tokenUsageQuerySchema, type DashboardDto, type SignInEventsDto, type SignInOutcome, type TokenUsageDto } from "@thermis/shared";
import type { AppContext } from "../../context.js";
import { parse, requirePermission } from "../../http/middleware.js";
import type { Prisma } from "../../lib/prisma.js";

const OUTCOME_TYPES = { success: "LOGIN_SUCCESS", failure: "LOGIN_FAILURE", rejected: "LOGIN_REJECTED" } as const;
const TYPE_OUTCOME: Record<string, SignInOutcome> = { LOGIN_SUCCESS: "success", LOGIN_FAILURE: "failure", LOGIN_REJECTED: "rejected" };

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

  // Detail behind the "Sign-ins" card: the individual LOGIN_* events of the window, newest first.
  r.get("/sign-ins", requirePermission("dashboard:read"), async (req, res) => {
    const q = parse(signInEventsQuerySchema, req.query);
    const since = new Date(Date.now() - q.hours * 3600_000);
    const base: Prisma.AuthEventWhereInput = {
      createdAt: { gte: since },
      ...(q.q ? { OR: [{ subject: { contains: q.q, mode: "insensitive" } }, { reason: { contains: q.q, mode: "insensitive" } }, { clientId: { contains: q.q, mode: "insensitive" } }] } : {}),
    };
    const types = q.outcome === "all" ? Object.values(OUTCOME_TYPES) : [OUTCOME_TYPES[q.outcome]];
    const [grouped, total, rows] = await Promise.all([
      ctx.db.authEvent.groupBy({ by: ["type"], where: { ...base, type: { in: Object.values(OUTCOME_TYPES) } }, _count: true }),
      ctx.db.authEvent.count({ where: { ...base, type: { in: types } } }),
      ctx.db.authEvent.findMany({ where: { ...base, type: { in: types } }, orderBy: { createdAt: "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    ]);
    const clientIds = [...new Set(rows.map((e) => e.clientId).filter((c): c is string => !!c))];
    const providerIds = [...new Set(rows.map((e) => e.providerId).filter((p): p is string => !!p))];
    const [clients, providers] = await Promise.all([
      clientIds.length ? ctx.db.oAuthClient.findMany({ where: { hydraClientId: { in: clientIds } }, select: { hydraClientId: true, application: { select: { id: true, name: true } } } }) : [],
      providerIds.length ? ctx.db.identityProvider.findMany({ where: { id: { in: providerIds } }, select: { id: true, name: true } }) : [],
    ]);
    const appByClient = new Map(clients.map((c) => [c.hydraClientId, c.application]));
    const providerById = new Map(providers.map((p) => [p.id, p.name]));
    const count = (t: string) => grouped.find((g) => g.type === t)?._count ?? 0;
    const body: SignInEventsDto = {
      windowHours: q.hours,
      total,
      page: q.page,
      pageSize: q.pageSize,
      counts: { success: count("LOGIN_SUCCESS"), failure: count("LOGIN_FAILURE"), rejected: count("LOGIN_REJECTED") },
      items: rows.map((e) => ({
        id: e.id,
        outcome: TYPE_OUTCOME[e.type] ?? "failure",
        createdAt: e.createdAt.toISOString(),
        clientId: e.clientId,
        applicationId: (e.clientId && appByClient.get(e.clientId)?.id) || null,
        applicationName: (e.clientId && appByClient.get(e.clientId)?.name) || null,
        providerId: e.providerId,
        providerName: (e.providerId && providerById.get(e.providerId)) || null,
        subject: e.subject,
        reason: e.reason,
      })),
    };
    res.json(body);
  });

  // Detail behind the "Tokens issued" card. The token hook stores hourly counters per client and
  // grant type only (no per-token records, no token material), so this is the available granularity.
  r.get("/tokens", requirePermission("dashboard:read"), async (req, res) => {
    const q = parse(tokenUsageQuerySchema, req.query);
    const since = new Date(Date.now() - q.hours * 3600_000);
    const stats = await ctx.db.tokenIssuanceStat.findMany({ where: { bucketStart: { gte: since } } });
    const clientIds = [...new Set(stats.map((s) => s.clientId))];
    const clients = clientIds.length ? await ctx.db.oAuthClient.findMany({ where: { hydraClientId: { in: clientIds } }, select: { hydraClientId: true, application: { select: { id: true, name: true } } } }) : [];
    const appByClient = new Map(clients.map((c) => [c.hydraClientId, c.application]));
    const grouped = new Map<string, TokenUsageDto["rows"][number]>();
    for (const s of stats) {
      const key = `${s.clientId}\u0000${s.grantType}`;
      const last = s.bucketStart.toISOString();
      const row = grouped.get(key) ?? { clientId: s.clientId, applicationId: appByClient.get(s.clientId)?.id ?? null, applicationName: appByClient.get(s.clientId)?.name ?? null, grantType: s.grantType, count: 0, denied: 0, lastBucket: last };
      row.count += s.count;
      row.denied += s.denied;
      if (last > row.lastBucket) row.lastBucket = last;
      grouped.set(key, row);
    }
    const hours = Array.from({ length: q.hours }, (_, i) => {
      const d = new Date(Date.now() - (q.hours - 1 - i) * 3600_000);
      d.setUTCMinutes(0, 0, 0);
      return d.toISOString();
    });
    const body: TokenUsageDto = {
      windowHours: q.hours,
      total: stats.reduce((a, s) => a + s.count, 0),
      denied: stats.reduce((a, s) => a + s.denied, 0),
      rows: [...grouped.values()].sort((a, b) => b.count - a.count || (a.applicationName ?? a.clientId).localeCompare(b.applicationName ?? b.clientId)),
      series: hours.map((bucket) => {
        const inBucket = stats.filter((s) => s.bucketStart.toISOString() === bucket);
        return { bucket, count: inBucket.reduce((a, s) => a + s.count, 0), denied: inBucket.reduce((a, s) => a + s.denied, 0) };
      }),
    };
    res.json(body);
  });
  return r;
}
