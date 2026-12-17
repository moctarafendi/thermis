// Audit log: the writers every module uses (audit, auditFailure, recordHistory) and the
// /api/audit-logs search. Characterization tests: written against the code before the layered
// refactor, so the refactor must keep every filter, sort order, response field and redaction.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/context.js";
import { audit, auditFailure, recordHistory } from "../../src/infrastructure/persistence/prisma-audit-log.js";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const suffix = Date.now().toString(36);
const action = (n: string) => `it_audit_${suffix}.${n}`;

describe.skipIf(!integrationEnabled)("audit log", () => {
  let h: Harness;
  let admin: Awaited<ReturnType<Harness["sessionFor"]>>;
  let appAdmin: Awaited<ReturnType<Harness["sessionFor"]>>;
  const targetId = `it-target-${suffix}`;
  const actor: Actor = {
    type: "ADMIN",
    id: `it-actor-${suffix}`,
    email: `It.Auditor.${suffix}@Thermis.test`,
    ipAddress: "10.0.0.7",
    userAgent: "x".repeat(400),
    requestId: `req-${suffix}`,
  };

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    appAdmin = await h.sessionFor("APPLICATION_ADMIN", "it-appadmin@thermis.test");
  });

  afterAll(async () => {
    await h?.ctx.db.auditLog.deleteMany({ where: { action: { startsWith: `it_audit_${suffix}` } } });
    await h?.ctx.db.configurationHistory.deleteMany({ where: { entityId: targetId } });
    await h?.close();
  });

  it("writes an entry with actor context, redacting secrets and trimming the user agent", async () => {
    await audit(h.ctx.db, actor, {
      action: action("one"),
      targetType: "it_thing",
      targetId,
      targetName: "Alpha Widget",
      details: { name: "a", clientSecret: "super-secret", nested: { password: "pw", ok: 1 } },
    });
    const row = await h.ctx.db.auditLog.findFirstOrThrow({ where: { action: action("one") } });
    expect(row).toMatchObject({
      actorType: "ADMIN",
      actorId: actor.id,
      actorEmail: actor.email,
      targetType: "it_thing",
      targetId,
      targetName: "Alpha Widget",
      outcome: "SUCCESS",
      ipAddress: "10.0.0.7",
      requestId: `req-${suffix}`,
    });
    expect(row.userAgent).toHaveLength(300);
    expect(JSON.stringify(row.details)).not.toContain("super-secret");
    expect(JSON.stringify(row.details)).not.toContain('"pw"');
    expect((row.details as { nested: { ok: number } }).nested.ok).toBe(1);

    await audit(h.ctx.db, { type: "SYSTEM", id: null, email: null }, { action: action("two"), targetType: "it_other" });
    const sys = await h.ctx.db.auditLog.findFirstOrThrow({ where: { action: action("two") } });
    expect(sys).toMatchObject({
      actorType: "SYSTEM",
      actorId: null,
      targetId: null,
      targetName: null,
      details: null,
      ipAddress: null,
      userAgent: null,
      requestId: null,
    });
  });

  it("records failures with the error message and never throws", async () => {
    await auditFailure(
      h.ctx.db,
      actor,
      { action: action("fail"), targetType: "it_thing", targetId, details: { step: "hydra" } },
      new Error("boom ".repeat(200)),
    );
    const row = await h.ctx.db.auditLog.findFirstOrThrow({ where: { action: action("fail") } });
    expect(row.outcome).toBe("FAILURE");
    expect((row.details as { step: string; error: string }).step).toBe("hydra");
    expect((row.details as { error: string }).error).toHaveLength(500);

    // a broken database client must not surface: the caller's original error is what matters
    const broken = { auditLog: { create: () => Promise.reject(new Error("db down")) } } as unknown as typeof h.ctx.db;
    await expect(auditFailure(broken, actor, { action: action("lost"), targetType: "it_thing" }, new Error("x"))).resolves.toBeUndefined();
  });

  it("versions configuration history per entity and redacts the snapshot", async () => {
    const versions = await h.ctx.db.$transaction(async (tx) => [
      await recordHistory(tx, actor, "SCOPE", targetId, { name: "v1", clientSecret: "s1" }, "first"),
      await recordHistory(tx, actor, "SCOPE", targetId, { name: "v2" }, "second"),
      await recordHistory(tx, actor, "API_RESOURCE", targetId, { name: "other type" }, "own sequence"),
    ]);
    expect(versions).toEqual([1, 2, 1]);
    const rows = await h.ctx.db.configurationHistory.findMany({
      where: { entityId: targetId },
      orderBy: [{ entityType: "asc" }, { version: "asc" }],
    });
    expect(rows.map((r) => [r.entityType, r.version, r.changeSummary, r.changedById, r.changedByEmail])).toEqual([
      ["SCOPE", 1, "first", actor.id, actor.email],
      ["SCOPE", 2, "second", actor.id, actor.email],
      ["API_RESOURCE", 1, "own sequence", actor.id, actor.email],
    ]);
    expect(JSON.stringify(rows[0]!.snapshot)).not.toContain("s1");
  });

  it("searches by action, target, actor and free text, newest first", async () => {
    // make createdAt order deterministic
    const base = Date.now() - 60_000;
    await h.ctx.db.auditLog.updateMany({ where: { action: action("one") }, data: { createdAt: new Date(base) } });
    await h.ctx.db.auditLog.updateMany({ where: { action: action("fail") }, data: { createdAt: new Date(base + 1000) } });
    await h.ctx.db.auditLog.updateMany({ where: { action: action("two") }, data: { createdAt: new Date(base + 2000) } });

    const byTarget = await admin.get(`/api/audit-logs?targetType=it_thing&targetId=${targetId}`);
    expect(byTarget.status).toBe(200);
    expect(byTarget.body).toMatchObject({ total: 2, page: 1, pageSize: 25 });
    expect(byTarget.body.items.map((i: { action: string }) => i.action)).toEqual([action("fail"), action("one")]);
    const item = byTarget.body.items[1];
    expect(Object.keys(item).sort()).toEqual(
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
    expect(item.createdAt).toBe(new Date(base).toISOString());

    const byAction = await admin.get(`/api/audit-logs?action=${encodeURIComponent(action("two"))}`);
    expect(byAction.body.total).toBe(1);
    expect(byAction.body.items[0].actorType).toBe("SYSTEM");

    const byActor = await admin.get(`/api/audit-logs?actorId=${actor.id}`);
    expect(byActor.body.total).toBe(2);

    // q: case-insensitive "contains" on actor e-mail, target name or action
    expect((await admin.get(`/api/audit-logs?q=${encodeURIComponent(`it.auditor.${suffix}@thermis`)}`)).body.total).toBe(2);
    expect((await admin.get(`/api/audit-logs?q=ALPHA%20widget&targetId=${targetId}`)).body.total).toBe(1);
    expect((await admin.get(`/api/audit-logs?q=${encodeURIComponent(`IT_AUDIT_${suffix}`)}`)).body.total).toBe(3);
  });

  it("filters by time range and paginates", async () => {
    const all = await admin.get(`/api/audit-logs?q=${encodeURIComponent(`it_audit_${suffix}`)}`);
    const times = all.body.items.map((i: { createdAt: string }) => i.createdAt);
    expect(times).toHaveLength(3);
    const [newest, middle, oldest] = times;

    const from = await admin.get(`/api/audit-logs?q=it_audit_${suffix}&from=${encodeURIComponent(middle)}`);
    expect(from.body.items.map((i: { createdAt: string }) => i.createdAt)).toEqual([newest, middle]);
    const to = await admin.get(`/api/audit-logs?q=it_audit_${suffix}&to=${encodeURIComponent(middle)}`);
    expect(to.body.items.map((i: { createdAt: string }) => i.createdAt)).toEqual([middle, oldest]);
    const both = await admin.get(
      `/api/audit-logs?q=it_audit_${suffix}&from=${encodeURIComponent(middle)}&to=${encodeURIComponent(middle)}`,
    );
    expect(both.body.total).toBe(1);

    const page2 = await admin.get(`/api/audit-logs?q=it_audit_${suffix}&page=2&pageSize=2`);
    expect(page2.body).toMatchObject({ total: 3, page: 2, pageSize: 2 });
    expect(page2.body.items.map((i: { createdAt: string }) => i.createdAt)).toEqual([oldest]);

    expect((await admin.get("/api/audit-logs?pageSize=101")).status).toBe(422);
    expect((await admin.get("/api/audit-logs?page=0")).status).toBe(422);
  });

  it("lists distinct actions alphabetically", async () => {
    const res = await admin.get("/api/audit-logs/actions");
    expect(res.status).toBe(200);
    const mine = res.body.filter((a: string) => a.startsWith(`it_audit_${suffix}`));
    expect(mine).toEqual([action("fail"), action("one"), action("two")]);
    expect(new Set(res.body).size).toBe(res.body.length);
    expect(res.body).toEqual([...res.body].sort((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("requires audit:read", async () => {
    expect((await appAdmin.get("/api/audit-logs")).status).toBe(403);
    expect((await appAdmin.get("/api/audit-logs/actions")).status).toBe(403);
  });
});
