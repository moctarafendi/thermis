import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { aspNetHashPassword, aspNetVerifyHashedPassword } from "../../src/security/aspnet-crypto.js";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

/**
 * Internal endpoints behind /api/PasswordHistory and /Account/ChangePassword against PostgreSQL.
 * Uses PASSWORD_HISTORY_API_SECRET from .env, or the harness's test-only value when it is not set.
 */
describe.skipIf(!integrationEnabled)("password history and change-password target (PostgreSQL)", () => {
  let h: Harness;
  let call: (path: string, body: object) => supertest.Test;
  const user = `It.Tester.${Date.now()}@pwh.thermis.test`;
  const providers: string[] = [];
  const domain = `cp-${Date.now()}.thermis.test`;

  beforeAll(async () => {
    h = await createHarness();
    const agent = supertest(h.internal);
    call = (path, body) => agent.post(`/internal${path}`).set("authorization", `Bearer ${h.env.INTERNAL_SERVICE_TOKEN}`).send(body);
  });

  afterAll(async () => {
    if (!h) return;
    await h.ctx.db.$executeRaw`DELETE FROM "PasswordHistory" WHERE lower("username") = lower(${user})`;
    await h.ctx.db.emailDomain.deleteMany({ where: { domain } });
    await h.ctx.db.identityProvider.deleteMany({ where: { id: { in: providers } } });
    await h.close();
  });

  it("records, rejects reuse case-insensitively and trims to the limit", async () => {
    const apiKey = await aspNetHashPassword(h.env.PASSWORD_HISTORY_API_SECRET!);
    const change = (password: string, username = user) => call("/v1/password-history", { username, password, apiKey });

    for (const p of ["Pw#00001", "Pw#00002", "Pw#00003", "Pw#00004"]) {
      const r = await change(p);
      expect(r.status).toBe(200);
      expect(r.body.outcome).toBe("ok");
    }
    const again = await change("Pw#00004", user.toUpperCase());
    expect(again.body).toMatchObject({ outcome: "rejected", code: "PASSWORD_SAME_AS_HISTORY" });

    const rows = await h.ctx.db.$queryRaw<
      { password: string }[]
    >`SELECT "password" FROM "PasswordHistory" WHERE lower("username") = lower(${user})`;
    expect(rows).toHaveLength(h.env.PASSWORD_HISTORY_LIMIT);
    expect(await aspNetVerifyHashedPassword(rows[0]!.password, "Pw#00001" + h.env.PASSWORD_HISTORY_PEPPER)).toBe(false);

    expect((await call("/v1/password-history", { username: user, password: "Pw#00009", apiKey: "nope" })).body).toEqual({
      outcome: "unauthorized",
    });
  });

  it("serialises concurrent changes of one user (no duplicate acceptance, never above the limit)", async () => {
    const apiKey = await aspNetHashPassword(h.env.PASSWORD_HISTORY_API_SECRET!);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => call("/v1/password-history", { username: user, password: "Same#Concurrent1", apiKey })),
    );
    expect(results.filter((r) => r.body.outcome === "ok")).toHaveLength(1);
    const counted = await h.ctx.db.$queryRaw<
      { n: bigint }[]
    >`SELECT count(*) AS n FROM "PasswordHistory" WHERE lower("username") = lower(${user})`;
    expect(Number(counted[0]?.n)).toBe(h.env.PASSWORD_HISTORY_LIMIT);
  });

  it("resolves the change-password URL by domain, else the first active B2C provider", async () => {
    const mk = (
      slug: string,
      type: "ENTRA_ID" | "AZURE_AD_B2C",
      displayOrder: number,
      changePasswordUrl: string | null,
      status: "ACTIVE" | "DISABLED" = "ACTIVE",
    ) =>
      h.ctx.db.identityProvider
        .create({ data: { name: slug, slug: `${slug}-${Date.now()}`, type, status, displayOrder, changePasswordUrl } })
        .then((p) => (providers.push(p.id), p));
    const ad = await mk("it-ad", "ENTRA_ID", 0, "https://ad.example.com/change");
    await mk("it-b2c-disabled", "AZURE_AD_B2C", -100, "https://disabled.example.com/change", "DISABLED");
    await mk("it-b2c-nourl", "AZURE_AD_B2C", -90, null);
    const b2c = await mk("it-b2c", "AZURE_AD_B2C", -80, "https://b2c.example.com/change");
    await h.ctx.db.emailDomain.create({ data: { domain, providerId: ad.id, groupLabel: "AIHO-SO", isActive: false } });

    expect((await call("/v1/change-password-target", { email: `budi@${domain.toUpperCase()}` })).body).toEqual({
      result: "ok",
      url: "https://ad.example.com/change",
      providerId: ad.id,
      source: "email_domain",
    });
    expect((await call("/v1/change-password-target", { email: "budi@unregistered.example" })).body).toEqual({
      result: "ok",
      url: "https://b2c.example.com/change",
      providerId: b2c.id,
      source: "default_b2c",
    });
    expect((await call("/v1/change-password-target", { email: "not-an-email" })).body).toEqual({ result: "invalid_email" });
  });
});
