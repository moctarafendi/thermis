// Token, signing-key and session operations (/api/security) against the real stack.
// Characterization tests: written against the code before the layered refactor, so the refactor
// must keep every response shape, Hydra call, rate limit and audit entry.
// Key rotation uses a stubbed Hydra so the local signing keys are not rotated on every test run.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createApiApp } from "../../src/app.js";
import type { HydraAdmin } from "../../src/hydra/hydra-admin.js";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<Harness["sessionFor"]>>;

const suffix = Date.now().toString(36);
const PRIVATE_JWK_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "k"];

describe.skipIf(!integrationEnabled)("security: keys, tokens, sessions", () => {
  let h: Harness;
  let admin: Session;
  let auditor: Session;
  const apps: string[] = [];
  const identities: string[] = [];
  let app: { id: string; clientId: string; secret: string };

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    auditor = await h.sessionFor("AUDITOR", "it-auditor@thermis.test");
    const reg = await admin.post("/api/applications", {
      general: { name: `IT Security ${suffix}`, type: "M2M", owner: "QA", businessDomain: "Ops", environment: "DEVELOPMENT" },
      oauth: { tokenEndpointAuthMethod: "client_secret_post", grantTypes: ["client_credentials"], scopes: ["customer.read"] },
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    apps.push(reg.body.application.id);
    app = { id: reg.body.application.id, clientId: reg.body.clientId, secret: reg.body.clientSecret };
  });

  afterAll(async () => {
    for (const id of apps) await admin.del(`/api/applications/${id}`);
    if (identities.length) await h.ctx.db.federatedIdentity.deleteMany({ where: { id: { in: identities } } });
    await h?.close();
  });

  const lastAudit = (where: { action: string; targetId?: string }) =>
    h.ctx.db.auditLog.findFirstOrThrow({ where, orderBy: { createdAt: "desc" } });
  const accessToken = async () => {
    const res = await supertest(h.env.HYDRA_PUBLIC_URL)
      .post("/oauth2/token")
      .type("form")
      .send({ grant_type: "client_credentials", client_id: app.clientId, client_secret: app.secret, scope: "customer.read" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.access_token as string;
  };

  it("lists the signing key sets without private key material", async () => {
    const res = await auditor.get("/api/security/keys");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["jwksUri", "published", "sets"]);
    expect(res.body.sets.map((s: { set: string }) => s.set)).toEqual(["hydra.openid.id-token", "hydra.jwt.access-token"]);
    expect(res.body.sets[0].keys.length).toBeGreaterThan(0);
    expect(res.body.jwksUri).toMatch(/\/jwks\.json$|\/jwks$/);
    const keys = [...res.body.sets.flatMap((s: { keys: unknown[] }) => s.keys), ...res.body.published] as Record<string, unknown>[];
    for (const k of keys) for (const f of PRIVATE_JWK_FIELDS) expect(k).not.toHaveProperty(f);
  });

  it("rotates a key set (stubbed Hydra), audits the new key ids and validates the input", async () => {
    const calls: [string, string][] = [];
    const hydra = Object.create(h.ctx.hydra) as HydraAdmin;
    hydra.createKey = async (set: string, alg: string) => {
      calls.push([set, alg]);
      return [{ kid: `thermis-it-${suffix}`, kty: "RSA", alg, use: "sig", n: "AQAB", e: "AQAB" }] as Awaited<
        ReturnType<HydraAdmin["createKey"]>
      >;
    };
    const stubbed = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test", createApiApp({ ...h.ctx, hydra }));

    const res = await stubbed.post("/api/security/keys/rotate", { set: "hydra.jwt.access-token" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(calls).toEqual([["hydra.jwt.access-token", "RS256"]]);
    expect(res.body).toEqual({
      set: "hydra.jwt.access-token",
      keys: [{ kid: `thermis-it-${suffix}`, kty: "RSA", alg: "RS256", use: "sig", n: "AQAB", e: "AQAB" }],
    });
    const entry = await lastAudit({ action: "signing_key.rotated", targetId: "hydra.jwt.access-token" });
    expect(entry).toMatchObject({
      targetType: "key_set",
      targetName: "hydra.jwt.access-token",
      details: { alg: "RS256", kids: [`thermis-it-${suffix}`] },
    });

    expect((await stubbed.post("/api/security/keys/rotate", { set: "some.other.set" })).status).toBe(422);
    expect((await stubbed.post("/api/security/keys/rotate", { set: "hydra.openid.id-token", alg: "HS256" })).status).toBe(422);
    expect(calls).toHaveLength(1);
  });

  it("introspects tokens without caching and audits the result", async () => {
    const token = await accessToken();
    const res = await admin.post("/api/security/introspect", { token });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toMatchObject({ active: true, client_id: app.clientId, token_use: "access_token" });
    const entry = await lastAudit({ action: "token.introspected", targetId: app.clientId });
    // KNOWN QUIRK (kept by the refactor): `redact` treats every key containing "token" as secret,
    // so the harmless `tokenUse` value ("access_token") is stored as [REDACTED].
    expect(entry).toMatchObject({ targetType: "token", details: { active: true, clientId: app.clientId, tokenUse: "[REDACTED]" } });
    expect(JSON.stringify(entry.details)).not.toContain(token);

    const bogus = await admin.post("/api/security/introspect", { token: `not-a-real-token-${suffix}` });
    expect(bogus.status).toBe(200);
    expect(bogus.body).toEqual({ active: false });
    const inactive = await h.ctx.db.auditLog.findFirstOrThrow({
      where: { action: "token.introspected", targetId: null, actorEmail: "it-super@thermis.test" },
      orderBy: { createdAt: "desc" },
    });
    expect(inactive.details).toEqual({ active: false });

    expect((await admin.post("/api/security/introspect", { token: "short" })).status).toBe(422);
  });

  it("revokes all tokens of a client", async () => {
    const token = await accessToken();
    const unknown = await admin.post(`/api/security/clients/it-unknown-${suffix}/revoke-tokens`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.message).toBe("OAuth client not found");

    const res = await admin.post(`/api/security/clients/${app.clientId}/revoke-tokens`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect((await h.ctx.hydra.introspect(token)).active).toBe(false);
    const entry = await lastAudit({ action: "token.revoked", targetId: app.id });
    expect(entry).toMatchObject({
      targetType: "application",
      targetName: `IT Security ${suffix}`,
      details: { clientId: app.clientId, scope: "all access tokens of client" },
    });
  });

  it("searches federated identities and shows a subject's sessions", async () => {
    const local = await h.ctx.db.identityProvider.findUniqueOrThrow({ where: { slug: "local" } });
    const older = await h.ctx.db.federatedIdentity.create({
      data: {
        providerId: local.id,
        upstreamSubject: `it-a-${suffix}`,
        email: `it-sec-a-${suffix}@thermis.test`,
        displayName: `IT Sec Alice ${suffix}`,
        lastLoginAt: new Date(Date.now() - 60_000),
      },
    });
    const newer = await h.ctx.db.federatedIdentity.create({
      data: {
        providerId: local.id,
        upstreamSubject: `it-b-${suffix}`,
        email: `it-sec-b-${suffix}@thermis.test`,
        displayName: `IT Sec Bob ${suffix}`,
        lastLoginAt: new Date(),
      },
    });
    identities.push(older.id, newer.id);

    const byText = await auditor.get(`/api/security/identities?q=${encodeURIComponent(`it sec`)}`);
    expect(byText.status).toBe(200);
    const mine = byText.body.filter((r: { subject: string }) => identities.includes(r.subject));
    expect(mine).toEqual([
      {
        subject: newer.id,
        email: newer.email,
        displayName: newer.displayName,
        provider: local.name,
        providerType: "LOCAL",
        lastLoginAt: newer.lastLoginAt!.toISOString(),
      },
      {
        subject: older.id,
        email: older.email,
        displayName: older.displayName,
        provider: local.name,
        providerType: "LOCAL",
        lastLoginAt: older.lastLoginAt!.toISOString(),
      },
    ]);
    expect((await auditor.get(`/api/security/identities?q=${older.id}`)).body.map((r: { subject: string }) => r.subject)).toEqual([
      older.id,
    ]);
    expect(
      (await auditor.get(`/api/security/identities?q=${encodeURIComponent(`IT-SEC-B-${suffix}`)}`)).body.map(
        (r: { subject: string }) => r.subject,
      ),
    ).toEqual([newer.id]);
    const all = await auditor.get("/api/security/identities");
    expect(all.body.length).toBeLessThanOrEqual(50);

    const sessions = await auditor.get(`/api/security/sessions?subject=${newer.id}`);
    expect(sessions.status, JSON.stringify(sessions.body)).toBe(200);
    expect(sessions.body).toEqual({
      subject: newer.id,
      identity: { email: newer.email, displayName: newer.displayName, provider: local.name, lastLoginAt: newer.lastLoginAt!.toISOString() },
      sessions: [],
    });
    const anonymous = await auditor.get(`/api/security/sessions?subject=someone-${suffix}`);
    expect(anonymous.body).toEqual({ subject: `someone-${suffix}`, identity: null, sessions: [] });
    expect((await auditor.get("/api/security/sessions")).status).toBe(422);
  });

  it("revokes a subject's consent (and login) sessions", async () => {
    const all = await admin.post("/api/security/sessions/revoke", { subject: `it-subject-${suffix}` });
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body).toEqual({ ok: true });
    expect((await lastAudit({ action: "session.revoked", targetId: `it-subject-${suffix}` })).details).toEqual({
      clientId: "all",
      revokeLoginSessions: true,
    });

    const one = await admin.post("/api/security/sessions/revoke", {
      subject: `it-subject2-${suffix}`,
      clientId: app.clientId,
      revokeLoginSessions: false,
    });
    expect(one.status).toBe(200);
    const entry = await lastAudit({ action: "session.revoked", targetId: `it-subject2-${suffix}` });
    expect(entry).toMatchObject({ targetType: "subject", details: { clientId: app.clientId, revokeLoginSessions: false } });
  });

  it("enforces permissions", async () => {
    expect((await auditor.post("/api/security/keys/rotate", { set: "hydra.jwt.access-token" })).status).toBe(403);
    expect((await auditor.post("/api/security/introspect", { token: "x".repeat(20) })).status).toBe(403);
    expect((await auditor.post(`/api/security/clients/${app.clientId}/revoke-tokens`)).status).toBe(403);
    expect((await auditor.post("/api/security/sessions/revoke", { subject: "x" })).status).toBe(403);
  });

  it("rate-limits the sensitive operations to 30 per minute per administrator", async () => {
    const limited = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test", createApiApp(h.ctx));
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++)
      statuses.push((await limited.post("/api/security/introspect", { token: `rate-limit-probe-${i}-${suffix}` })).status);
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
    // read endpoints are not limited by it
    expect((await limited.get("/api/security/identities?q=nobody")).status).toBe(200);
  });
});
