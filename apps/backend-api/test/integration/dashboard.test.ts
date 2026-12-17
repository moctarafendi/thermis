// Dashboard summary (GET /api/dashboard) against the real database and Hydra. The database is
// shared with other data, so counters are checked as deltas after inserting known rows.
// Characterization test: written against the code before the layered refactor.
// (The /sign-ins and /tokens detail endpoints are covered by test/dashboard-detail.test.ts.)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import type { DashboardDto } from "@thermis/shared";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const suffix = Date.now().toString(36);
const CLIENT = `it-dash-${suffix}`;
const GRANT = `it_grant_${suffix}`;

describe.skipIf(!integrationEnabled)("dashboard summary", () => {
  let h: Harness;
  let auditor: Awaited<ReturnType<Harness["sessionFor"]>>;
  let appAdmin: Awaited<ReturnType<Harness["sessionFor"]>>;

  beforeAll(async () => {
    h = await createHarness();
    auditor = await h.sessionFor("AUDITOR", "it-auditor@thermis.test");
    appAdmin = await h.sessionFor("APPLICATION_ADMIN", "it-appadmin@thermis.test");
  });

  afterAll(async () => {
    await h?.ctx.db.authEvent.deleteMany({ where: { clientId: CLIENT } });
    await h?.ctx.db.tokenIssuanceStat.deleteMany({ where: { clientId: CLIENT } });
    await h?.close();
  });

  const summary = async () => {
    const res = await auditor.get("/api/dashboard");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as DashboardDto;
  };
  const currentHour = () => {
    const d = new Date();
    d.setUTCMinutes(0, 0, 0);
    return d;
  };

  it("has the documented shape, 24 hourly buckets ending with the current hour", async () => {
    const d = await summary();
    expect(Object.keys(d).sort()).toEqual([
      "applications",
      "authentication",
      "hydra",
      "identityProviders",
      "providerHealth",
      "recentActivity",
      "tokens",
    ]);
    expect(d.authentication.series).toHaveLength(24);
    expect(d.tokens.series).toHaveLength(24);
    expect(d.authentication.series.at(-1)!.bucket).toBe(currentHour().toISOString());
    expect(d.tokens.series.map((s) => s.bucket)).toEqual(d.authentication.series.map((s) => s.bucket));
    const gaps = d.authentication.series.slice(1).map((s, i) => Date.parse(s.bucket) - Date.parse(d.authentication.series[i]!.bucket));
    expect(new Set(gaps)).toEqual(new Set([3600_000]));
  });

  it("counts applications and providers like the database does", async () => {
    const d = await summary();
    const [byStatus, byType, providers] = await Promise.all([
      h.ctx.db.application.groupBy({ by: ["status"], _count: true }),
      h.ctx.db.application.groupBy({ by: ["type"], _count: true }),
      h.ctx.db.identityProvider.findMany({ orderBy: { displayOrder: "asc" } }),
    ]);
    const n = (s: string) => byStatus.find((x) => x.status === s)?._count ?? 0;
    expect(d.applications).toEqual({
      total: byStatus.reduce((a, x) => a + x._count, 0),
      active: n("ACTIVE"),
      disabled: n("DISABLED"),
      failed: n("FAILED") + n("PROVISIONING"),
      byType: Object.fromEntries(byType.map((x) => [x.type, x._count])),
    });
    expect(d.identityProviders.total).toBe(providers.length);
    expect(d.identityProviders.active).toBe(providers.filter((p) => p.status === "ACTIVE").length);
    expect(Object.values(d.identityProviders.byHealth).reduce((a, b) => a + b, 0)).toBe(providers.length);
    expect(d.providerHealth).toEqual(
      providers.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        status: p.healthStatus,
        lastHealthCheckAt: p.lastHealthCheckAt?.toISOString() ?? null,
      })),
    );
  });

  it("counts sign-ins of the last 24 hours, failures and rejections together in the series", async () => {
    const before = await summary();
    const now = new Date();
    await h.ctx.db.authEvent.createMany({
      data: [
        ...Array.from({ length: 3 }, () => ({ type: "LOGIN_SUCCESS" as const, clientId: CLIENT, createdAt: now })),
        ...Array.from({ length: 2 }, () => ({ type: "LOGIN_FAILURE" as const, clientId: CLIENT, createdAt: now })),
        { type: "LOGIN_REJECTED" as const, clientId: CLIENT, createdAt: now },
        { type: "CONSENT_GRANTED" as const, clientId: CLIENT, createdAt: now },
        { type: "LOGIN_SUCCESS" as const, clientId: CLIENT, createdAt: new Date(Date.now() - 25 * 3600_000) },
      ],
    });
    const after = await summary();
    expect(after.authentication.last24h.success - before.authentication.last24h.success).toBe(3);
    expect(after.authentication.last24h.failure - before.authentication.last24h.failure).toBe(2);
    expect(after.authentication.last24h.rejected - before.authentication.last24h.rejected).toBe(1);
    const [b, a] = [before.authentication.series.at(-1)!, after.authentication.series.at(-1)!];
    expect(a.bucket).toBe(b.bucket);
    expect(a.success - b.success).toBe(3);
    expect(a.failure - b.failure).toBe(3);
  });

  it("sums token counters of the last 24 hours by grant type and hour", async () => {
    const before = await summary();
    await h.ctx.db.tokenIssuanceStat.createMany({
      data: [
        { clientId: CLIENT, grantType: GRANT, bucketStart: currentHour(), count: 7, denied: 2 },
        { clientId: CLIENT, grantType: GRANT, bucketStart: new Date(currentHour().getTime() - 3 * 3600_000), count: 4, denied: 0 },
        { clientId: CLIENT, grantType: GRANT, bucketStart: new Date(currentHour().getTime() - 30 * 3600_000), count: 100, denied: 0 },
      ],
    });
    const after = await summary();
    expect(after.tokens.last24h - before.tokens.last24h).toBe(11);
    expect(after.tokens.denied24h - before.tokens.denied24h).toBe(2);
    expect(after.tokens.byGrantType[GRANT]).toBe(11);
    expect(after.tokens.series.at(-1)!.count - before.tokens.series.at(-1)!.count).toBe(7);
    expect(after.tokens.series.at(-4)!.count - before.tokens.series.at(-4)!.count).toBe(4);
  });

  it("shows the ten newest audit entries and the Hydra status", async () => {
    // other writers (the dev API, its scheduler) may add entries meanwhile: compare with the newest
    // ten just before and just after the call
    const newest = () => h.ctx.db.auditLog.findMany({ orderBy: { createdAt: "desc" }, take: 10 });
    const before = await newest();
    const d = await summary();
    const after = await newest();
    expect(d.recentActivity).toHaveLength(Math.min(10, after.length));
    const candidates = new Set([...before, ...after].map((a) => a.id));
    for (const a of d.recentActivity) expect(candidates).toContain(a.id);
    const times = d.recentActivity.map((a) => Date.parse(a.createdAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(Object.keys(d.recentActivity[0]!).sort()).toEqual(
      [
        "action",
        "actorEmail",
        "actorId",
        "actorType",
        "createdAt",
        "details",
        "id",
        "ipAddress",
        "outcome",
        "requestId",
        "targetId",
        "targetName",
        "targetType",
        "userAgent",
      ].sort(),
    );
    expect(d.hydra).toEqual({ reachable: true, version: await h.ctx.hydra.version(), issuer: (await h.ctx.hydra.discovery()).issuer });
  });

  it("requires a signed-in administrator with dashboard:read", async () => {
    // every role has dashboard:read; the 403 case is covered in test/dashboard-detail.test.ts
    expect((await appAdmin.get("/api/dashboard")).status).toBe(200);
    expect((await supertest(h.app).get("/api/dashboard")).status).toBe(401);
  });
});
