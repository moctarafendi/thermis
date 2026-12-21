// TOTP repository of local accounts: atomic step claim and recovery-code use, enable/reset, session revocation.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaLocalMfaRepository } from "../../src/infrastructure/persistence/prisma-local-mfa.repository.js";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const suffix = Date.now().toString(36);

describe.skipIf(!integrationEnabled)("PrismaLocalMfaRepository", () => {
  let h: Harness;
  let repo: PrismaLocalMfaRepository;

  const newAccount = (tag: string) =>
    h.ctx.db.localAccount.create({
      data: { email: `it-mfa-${tag}-${suffix}@example.test`, displayName: tag, passwordHash: "x" },
    });

  beforeAll(async () => {
    h = await createHarness();
    repo = new PrismaLocalMfaRepository(h.ctx.db);
  });

  afterAll(async () => {
    await h.ctx.db.localAccount.deleteMany({ where: { email: { contains: `-${suffix}@example.test` } } });
    await h.ctx.db.administrator.deleteMany({ where: { email: { contains: `-${suffix}@example.test` } } });
  });

  it("claimTotpStep lets exactly one of two parallel claims win and refuses older steps", async () => {
    const a = await newAccount("claim");
    const results = await Promise.all([repo.claimTotpStep(a.id, 100), repo.claimTotpStep(a.id, 100)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await repo.claimTotpStep(a.id, 99)).toBe(false);
    expect(await repo.claimTotpStep(a.id, 101)).toBe(true);
    expect((await repo.findMfaState(a.id))?.totpLastUsedStep).toBe(101);
  });

  it("useRecoveryCode lets exactly one parallel use win and lowers the remaining count", async () => {
    const a = await newAccount("recovery");
    await repo.setPendingTotpSecret(a.id, "enc");
    await repo.enableTotp(a.id, "enc", new Date(), 5, ["h1", "h2", "h3"]);
    const results = await Promise.all([repo.useRecoveryCode(a.id, "h1", new Date()), repo.useRecoveryCode(a.id, "h1", new Date())]);
    expect(results.filter((r) => r.used)).toHaveLength(1);
    expect(await repo.useRecoveryCode(a.id, "h1", new Date())).toEqual({ used: false, remaining: 2 });
    expect(await repo.useRecoveryCode(a.id, "nope", new Date())).toEqual({ used: false, remaining: 2 });
    expect(await repo.useRecoveryCode(a.id, "h2", new Date())).toEqual({ used: true, remaining: 1 });
  });

  it("enableTotp replaces old codes and clears the lockout", async () => {
    const a = await newAccount("enable");
    await repo.setPendingTotpSecret(a.id, "enc-secret");
    expect(await repo.findMfaState(a.id)).toMatchObject({ totpSecretEnc: "enc-secret", totpEnabledAt: null });
    await repo.setSignInState(a.id, { failedAttempts: 4, lockedUntil: new Date(Date.now() + 60_000) });
    const at = new Date();
    expect(await repo.enableTotp(a.id, "enc-secret", at, 7, ["c1", "c2"])).toBe(true);
    expect(await repo.findMfaState(a.id)).toMatchObject({
      totpEnabledAt: at,
      totpLastUsedStep: 7,
      failedAttempts: 0,
      lockedUntil: null,
    });
    const codes = await h.ctx.db.localAccountRecoveryCode.findMany({ where: { localAccountId: a.id } });
    expect(codes.map((c) => c.codeHash).sort()).toEqual(["c1", "c2"]);
  });

  it("enableTotp is conditional: a second call with the same secret, or a changed secret, returns false and keeps the codes", async () => {
    const a = await newAccount("enable-race");
    await repo.setPendingTotpSecret(a.id, "enc-1");
    const results = await Promise.all([
      repo.enableTotp(a.id, "enc-1", new Date(), 7, ["a1"]),
      repo.enableTotp(a.id, "enc-1", new Date(), 7, ["b1"]),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await repo.enableTotp(a.id, "enc-1", new Date(), 9, ["late"])).toBe(false);
    const codes = await h.ctx.db.localAccountRecoveryCode.findMany({ where: { localAccountId: a.id } });
    expect(codes).toHaveLength(1);
    expect(codes[0]!.codeHash).not.toBe("late");

    const b = await newAccount("enable-changed");
    await repo.setPendingTotpSecret(b.id, "enc-new");
    expect(await repo.enableTotp(b.id, "enc-old", new Date(), 1, ["x"])).toBe(false);
    expect(await repo.findMfaState(b.id)).toMatchObject({ totpEnabledAt: null });
    expect(await h.ctx.db.localAccountRecoveryCode.count({ where: { localAccountId: b.id } })).toBe(0);
  });

  it("resetTotp clears the columns and the codes; unknown account gives null", async () => {
    const a = await newAccount("reset");
    await repo.setPendingTotpSecret(a.id, "enc");
    await repo.enableTotp(a.id, "enc", new Date(), 3, ["c1"]);
    expect(await repo.resetTotp(a.id)).toEqual({ email: a.email });
    expect(await repo.findMfaState(a.id)).toMatchObject({ totpSecretEnc: null, totpEnabledAt: null, totpLastUsedStep: null });
    expect(await h.ctx.db.localAccountRecoveryCode.count({ where: { localAccountId: a.id } })).toBe(0);
    expect(await repo.resetTotp("00000000-0000-4000-8000-000000000000")).toBeNull();
    expect(await repo.findLocalAccountIdByEmail(a.email)).toBe(a.id);
  });

  it("findLocalSubject resolves the federated identity under the LOCAL provider", async () => {
    const a = await newAccount("subject");
    expect(await repo.findLocalSubject(a.id)).toBeNull();
    const local = await h.ctx.db.identityProvider.findFirstOrThrow({ where: { type: "LOCAL" } });
    const fi = await h.ctx.db.federatedIdentity.create({ data: { providerId: local.id, upstreamSubject: a.id } });
    expect(await repo.findLocalSubject(a.id)).toBe(fi.id);
  });

  it("revokeAdminSessions revokes only the sessions of that subject", async () => {
    const mk = (tag: string) =>
      h.ctx.db.administrator.create({
        data: {
          email: `it-mfa-adm-${tag}-${suffix}@example.test`,
          displayName: tag,
          subject: `it-mfa-sub-${tag}-${suffix}`,
          status: "ACTIVE",
        },
      });
    const [x, y] = [await mk("x"), await mk("y")];
    const session = (administratorId: string, tag: string, revokedAt?: Date) =>
      h.ctx.db.adminSession.create({
        data: { administratorId, tokenHash: `it-mfa-${tag}-${suffix}`, expiresAt: new Date(Date.now() + 3_600_000), revokedAt },
      });
    await session(x.id, "x1");
    await session(x.id, "x2");
    await session(x.id, "x3", new Date(0));
    await session(y.id, "y1");
    const at = new Date();
    expect(await repo.revokeAdminSessions(x.subject!, at)).toBe(2);
    expect(await h.ctx.db.adminSession.count({ where: { administratorId: x.id, revokedAt: null } })).toBe(0);
    expect(await h.ctx.db.adminSession.count({ where: { administratorId: y.id, revokedAt: null } })).toBe(1);
    expect(await repo.revokeAdminSessions("no-such-subject", at)).toBe(0);
  });
});
