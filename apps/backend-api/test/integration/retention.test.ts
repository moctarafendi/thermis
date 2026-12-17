import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RetainedTable } from "../../src/domain/retention/retention.js";
import { PrismaRetentionRepository } from "../../src/infrastructure/persistence/prisma-retention.repository.js";
import { createPrisma, type Db } from "../../src/lib/prisma.js";
import { integrationEnabled } from "./harness.js";

/**
 * The retention DELETE statements against PostgreSQL. Test rows are dated in 2000 (old) and 2002
 * (recent) and the cutoff is 2001-01-01, so a shared development database loses nothing of its own.
 */
describe.skipIf(!integrationEnabled)("data retention statements (PostgreSQL)", () => {
  const cutoff = new Date("2001-01-01T00:00:00Z");
  const old = new Date("2000-06-01T00:00:00Z");
  const recent = new Date("2002-06-01T00:00:00Z");
  const tag = `retention-${randomUUID()}`;
  let db: Db;
  let repo: PrismaRetentionRepository;
  let providerId: string;
  let adminId: string;

  const purgeAll = async (table: RetainedTable, limit = 1000) => {
    let total = 0;
    for (let n = limit; n === limit; total += n) n = await repo.purgeBatch(table, cutoff, limit);
    return total;
  };

  beforeAll(async () => {
    if (existsSync(".env")) process.loadEnvFile(".env");
    db = createPrisma(process.env.DATABASE_URL!);
    repo = new PrismaRetentionRepository(db);
    providerId = (await db.identityProvider.create({ data: { name: tag, slug: tag, type: "GENERIC_OIDC" } })).id;
    adminId = (await db.administrator.create({ data: { email: `${tag}@retention.thermis.test`, displayName: tag } })).id;
  });

  afterAll(async () => {
    if (!db) return;
    await db.authEvent.deleteMany({ where: { reason: tag } });
    await db.auditLog.deleteMany({ where: { targetId: tag } });
    await db.configurationHistory.deleteMany({ where: { entityId: { startsWith: tag } } });
    await db.tokenIssuanceStat.deleteMany({ where: { clientId: tag } });
    await db.identityProvider.deleteMany({ where: { id: providerId } }); // cascades to health checks
    await db.administrator.deleteMany({ where: { id: adminId } }); // cascades to sessions
    await db.$disconnect();
  });

  it("AuthEvent: deletes rows before the cutoff, in batches of at most `limit`", async () => {
    await db.authEvent.createMany({
      data: [
        ...Array.from({ length: 5 }, () => ({ type: "LOGIN_SUCCESS" as const, reason: tag, createdAt: old })),
        { type: "LOGIN_SUCCESS" as const, reason: tag, createdAt: recent },
      ],
    });
    expect(await repo.purgeBatch("AuthEvent", cutoff, 2)).toBe(2);
    expect(await purgeAll("AuthEvent")).toBe(3);
    expect(await db.authEvent.findMany({ where: { reason: tag }, select: { createdAt: true } })).toEqual([{ createdAt: recent }]);
  });

  it("AuditLog, TokenIssuanceStat, ProviderHealthCheck: old rows go, recent rows stay", async () => {
    await db.auditLog.createMany({
      data: [old, recent].map((createdAt) => ({
        actorType: "SYSTEM" as const,
        action: "retention.test",
        targetType: "test",
        targetId: tag,
        createdAt,
      })),
    });
    await db.tokenIssuanceStat.createMany({
      data: [old, recent].map((bucketStart) => ({ clientId: tag, grantType: "refresh_token", bucketStart, count: 1 })),
    });
    await db.providerHealthCheck.createMany({
      data: [old, recent].map((checkedAt) => ({ providerId, status: "HEALTHY" as const, checks: [], durationMs: 1, checkedAt })),
    });

    expect(await purgeAll("AuditLog")).toBe(1);
    expect(await purgeAll("TokenIssuanceStat")).toBe(1);
    expect(await purgeAll("ProviderHealthCheck")).toBe(1);
    expect(await db.auditLog.findMany({ where: { targetId: tag }, select: { createdAt: true } })).toEqual([{ createdAt: recent }]);
    expect(await db.tokenIssuanceStat.findMany({ where: { clientId: tag }, select: { bucketStart: true } })).toEqual([
      { bucketStart: recent },
    ]);
    expect(await db.providerHealthCheck.findMany({ where: { providerId }, select: { checkedAt: true } })).toEqual([{ checkedAt: recent }]);
  });

  it("ConfigurationHistory: keeps the newest version of every entity, however old", async () => {
    const history = (entityId: string, version: number, createdAt: Date) => ({
      entityType: "APPLICATION" as const,
      entityId,
      version,
      snapshot: { version },
      createdAt,
    });
    await db.configurationHistory.createMany({
      data: [
        // Changed long ago, never since: all old, the newest (v3) must stay.
        history(`${tag}-a`, 1, old),
        history(`${tag}-a`, 2, old),
        history(`${tag}-a`, 3, old),
        // A single old version: it is the newest, it stays.
        history(`${tag}-b`, 1, old),
        // Old versions behind a recent one go; the recent one stays.
        history(`${tag}-c`, 1, old),
        history(`${tag}-c`, 2, recent),
      ],
    });
    expect(await purgeAll("ConfigurationHistory")).toBe(3);
    const left = await db.configurationHistory.findMany({
      where: { entityId: { startsWith: tag } },
      select: { entityId: true, version: true },
      orderBy: { entityId: "asc" },
    });
    expect(left).toEqual([
      { entityId: `${tag}-a`, version: 3 },
      { entityId: `${tag}-b`, version: 1 },
      { entityId: `${tag}-c`, version: 2 },
    ]);
  });

  it("AdminSession: counted from expiry or revocation; open sessions stay", async () => {
    const session = (n: number, expiresAt: Date, revokedAt: Date | null) => ({
      tokenHash: `${tag}-${n}`,
      administratorId: adminId,
      createdAt: old,
      expiresAt,
      revokedAt,
    });
    await db.adminSession.createMany({
      data: [
        session(1, old, null), // expired long ago
        session(2, recent, old), // revoked long ago
        session(3, recent, null), // still counts as recent
      ],
    });
    expect(await purgeAll("AdminSession")).toBe(2);
    expect(await db.adminSession.findMany({ where: { administratorId: adminId }, select: { tokenHash: true } })).toEqual([
      { tokenHash: `${tag}-3` },
    ]);
  });
});
