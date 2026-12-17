// Identity providers and e-mail domains against the real stack. The local Hydra (through the
// OIDC gateway on :4444) acts as the upstream "generic OIDC" provider, so no Azure tenant is
// needed. Requires ALLOW_INSECURE_DISCOVERY=true (http://localhost issuer) in apps/backend-api/.env.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const ISSUER = process.env.IT_OIDC_ISSUER ?? "http://localhost:4444";
const suffix = Date.now().toString(36);

describe.skipIf(!integrationEnabled)("identity providers and e-mail domains", () => {
  let h: Harness;
  let admin: Awaited<ReturnType<Harness["sessionFor"]>>;
  let auditor: Awaited<ReturnType<Harness["sessionFor"]>>;
  const providers: string[] = [];
  const domains: string[] = [];

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    auditor = await h.sessionFor("AUDITOR", "it-auditor@thermis.test");
  });

  afterAll(async () => {
    for (const id of domains) await admin.del(`/api/email-domains/${id}`);
    for (const id of providers) await admin.del(`/api/identity-providers/${id}`);
    await h?.close();
  });

  const generic = (name: string, extra: Record<string, unknown> = {}) => ({
    type: "GENERIC_OIDC",
    name,
    issuer: ISSUER,
    clientId: "it-upstream-client",
    clientSecret: "it-upstream-secret",
    claimMappings: [{ sourceClaim: "upn", targetClaim: "email" }],
    ...extra,
  });

  it("discovers metadata of a generic OIDC provider", async () => {
    const res = await admin.post("/api/identity-providers/discover", { type: "GENERIC_OIDC", issuer: ISSUER });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.authority).toBe(ISSUER);
    expect(res.body.discoveryUrl).toBe(`${ISSUER}/.well-known/openid-configuration`);
    expect(res.body.metadata.issuer).toBe(ISSUER);
    expect(res.body.metadata.tokenEndpoint).toBe(`${ISSUER}/connect/token`);
  });

  it("creates a provider: derives a unique slug, stores the secret encrypted, records history", async () => {
    const name = `IT Upstream ${suffix}`;
    const first = await admin.post("/api/identity-providers", generic(name));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    providers.push(first.body.id);
    expect(first.body.slug).toBe(`it-upstream-${suffix}`);
    expect(first.body.version).toBe(1);
    expect(first.body.status).toBe("DRAFT");
    expect(first.body.callbackUrl).toMatch(new RegExp(`/federation/callback/it-upstream-${suffix}$`));
    expect(first.body.oidc).toMatchObject({
      issuer: ISSUER,
      clientId: "it-upstream-client",
      hasClientSecret: true,
      tokenEndpointAuthMethod: "client_secret_post",
      usePkce: true,
      scopes: ["openid", "profile", "email"],
    });
    expect(first.body.claimMappings).toEqual([{ sourceClaim: "upn", targetClaim: "email" }]);
    expect(JSON.stringify(first.body)).not.toContain("it-upstream-secret");

    const stored = await h.ctx.db.oidcProviderConfig.findUniqueOrThrow({ where: { providerId: first.body.id } });
    expect(stored.clientSecretEnvelope).toBeTruthy();
    expect(stored.clientSecretEnvelope).not.toContain("it-upstream-secret");

    const second = await admin.post("/api/identity-providers", generic(name));
    expect(second.status).toBe(201);
    providers.push(second.body.id);
    expect(second.body.slug).toBe(`it-upstream-${suffix}-2`);

    const history = await admin.get(`/api/identity-providers/${first.body.id}/history`);
    expect(history.body.map((x: { version: number }) => x.version)).toEqual([1]);
    expect(history.body[0].changeSummary).toBe("Identity provider created");
    expect(JSON.stringify(history.body)).not.toContain("it-upstream-secret");
  });

  it("lists providers with issuer and application count", async () => {
    const res = await admin.get("/api/identity-providers");
    expect(res.status).toBe(200);
    const row = res.body.find((p: { id: string }) => p.id === providers[0]);
    expect(row).toMatchObject({
      type: "GENERIC_OIDC",
      issuer: ISSUER,
      applicationCount: 0,
      healthStatus: "UNKNOWN",
      lastHealthCheckAt: null,
    });
  });

  it("rejects invalid creates", async () => {
    const noSecret = await admin.post("/api/identity-providers", generic(`IT NoSecret ${suffix}`, { clientSecret: undefined }));
    expect(noSecret.status).toBe(422);
    expect(noSecret.body.error.details).toEqual([
      { path: "clientSecret", message: "Client secret is required for this authentication method" },
    ]);

    const local = await admin.post("/api/identity-providers", { type: "LOCAL", name: `IT Local ${suffix}` });
    expect(local.status).toBe(409);
    expect(local.body.error.message).toBe("A Local Identity provider already exists");

    const unreachable = await admin.post("/api/identity-providers", generic(`IT Bad ${suffix}`, { issuer: "http://localhost:1" }));
    expect(unreachable.status).toBe(422);
    expect(unreachable.body.error.details[0].path).toMatch(/^metadata\./);
  });

  it("updates with optimistic locking, keeps the secret when omitted and summarizes the change", async () => {
    const id = providers[0]!;
    const before = await admin.get(`/api/identity-providers/${id}`);
    const body = {
      version: before.body.version,
      provider: generic(`IT Renamed ${suffix}`, { clientSecret: undefined, slug: before.body.slug, status: "ACTIVE" }),
    };
    const upd = await admin.put(`/api/identity-providers/${id}`, body);
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body).toMatchObject({ version: 2, name: `IT Renamed ${suffix}`, status: "ACTIVE", slug: before.body.slug });
    expect(upd.body.oidc.hasClientSecret).toBe(true);

    const stale = await admin.put(`/api/identity-providers/${id}`, body);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("VERSION_CONFLICT");

    const typeChange = await admin.put(`/api/identity-providers/${id}`, { version: 2, provider: { type: "LOCAL", name: "IT Local" } });
    expect(typeChange.status).toBe(422);
    expect(typeChange.body.error.details).toEqual([{ path: "type", message: "The provider type cannot be changed" }]);

    const slugTaken = await admin.put(`/api/identity-providers/${id}`, {
      version: 2,
      provider: generic("IT Slug", { slug: `it-upstream-${suffix}-2` }),
    });
    expect(slugTaken.status).toBe(422);
    expect(slugTaken.body.error.details).toEqual([{ path: "slug", message: "Slug already in use" }]);

    const history = await admin.get(`/api/identity-providers/${id}/history`);
    expect(history.body.map((x: { version: number }) => x.version)).toEqual([2, 1]);
    // Only fields that really changed are listed (unchanged slug, metadata, ... are not).
    expect(history.body[0].changeSummary).toBe("Updated name, status");

    const audit = await h.ctx.db.auditLog.findFirstOrThrow({
      where: { targetId: id, action: "identity_provider.updated" },
      orderBy: { createdAt: "desc" },
    });
    const paths = (audit.details as { changes: { path: string }[] }).changes.map((c) => c.path);
    expect(paths).toEqual(["name", "status"]);
    expect(paths).not.toContain("clientSecret");
  });

  it("replacing the secret is recorded without the value", async () => {
    const id = providers[0]!;
    const cur = await admin.get(`/api/identity-providers/${id}`);
    const upd = await admin.put(`/api/identity-providers/${id}`, {
      version: cur.body.version,
      provider: generic(cur.body.name, { clientSecret: "it-new-secret", slug: cur.body.slug, status: "ACTIVE" }),
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    const history = await admin.get(`/api/identity-providers/${id}/history`);
    expect(history.body[0].changeSummary).toBe("Updated clientSecret");
    expect(JSON.stringify(history.body)).not.toContain("it-new-secret");
  });

  it("tests a saved provider and stores the health check", async () => {
    const id = providers[0]!;
    const res = await admin.post(`/api/identity-providers/${id}/test`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.checks.map((c: { id: string }) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["tls", "jwks", "client_credentials", "scopes"]));
    expect(["HEALTHY", "DEGRADED", "UNHEALTHY"]).toContain(res.body.status);
    expect(res.body.id).toBeTruthy();

    const detail = await admin.get(`/api/identity-providers/${id}`);
    expect(detail.body.healthStatus).toBe(res.body.status);
    expect(detail.body.recentChecks[0]).toMatchObject({ id: res.body.id, status: res.body.status });
  });

  it("tests an unsaved manual configuration without storing anything", async () => {
    const res = await admin.post(
      "/api/identity-providers/test",
      generic(`IT Draft ${suffix}`, {
        mode: "manual",
        authorizationEndpoint: `${ISSUER}/connect/authorize`,
        tokenEndpoint: `${ISSUER}/connect/token`,
        jwksUri: `${ISSUER}/.well-known/openid-configuration/jwks`,
      }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.checks[0]).toMatchObject({ id: "discovery", status: "warn" });
    expect(res.body.checks.find((c: { id: string }) => c.id === "scopes")).toMatchObject({
      status: "pass",
      detail: "openid profile email",
    });
    expect(res.body.id).toBeUndefined();
  });

  it("tests the local identity store", async () => {
    const local = await h.ctx.db.identityProvider.findUniqueOrThrow({ where: { slug: "local" } });
    const res = await admin.post(`/api/identity-providers/${local.id}/test`);
    expect(res.status).toBe(200);
    expect(res.body.checks.map((c: { id: string }) => c.id)).toEqual(["store", "accounts"]);
  });

  it("maps e-mail domains to providers", async () => {
    const domain = `it-${suffix}.example.com`;
    const created = await admin.post("/api/email-domains", { domain, providerId: providers[0], groupLabel: "IT", isActive: true });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    domains.push(created.body.id);
    expect(created.body).toMatchObject({
      domain,
      providerId: providers[0],
      providerType: "GENERIC_OIDC",
      groupLabel: "IT",
      isActive: true,
      description: "",
    });

    const dup = await admin.post("/api/email-domains", { domain, providerId: providers[1], isActive: true });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe(`Domain '${domain}' is already mapped`);

    const local = await h.ctx.db.identityProvider.findUniqueOrThrow({ where: { slug: "local" } });
    const toLocal = await admin.post("/api/email-domains", { domain: `local-${domain}`, providerId: local.id, isActive: true });
    expect(toLocal.status).toBe(422);

    const moved = await admin.put(`/api/email-domains/${created.body.id}`, {
      domain,
      providerId: providers[1],
      isActive: false,
      description: "moved",
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ providerId: providers[1], isActive: false, description: "moved" });

    const list = await admin.get("/api/email-domains");
    expect(list.body.find((d: { id: string }) => d.id === created.body.id)).toMatchObject({ domain, providerName: expect.any(String) });

    // a provider that owns domains cannot be deleted
    const blocked = await admin.del(`/api/identity-providers/${providers[1]}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toBe(`Provider owns e-mail domains (${domain}). Remove or remap them first.`);

    expect((await admin.del(`/api/email-domains/${created.body.id}`)).status).toBe(204);
    expect((await admin.del(`/api/email-domains/${created.body.id}`)).status).toBe(404);
    domains.pop();
  });

  it("deletes providers and enforces RBAC", async () => {
    expect((await auditor.get("/api/identity-providers")).status).toBe(200);
    expect((await auditor.post("/api/identity-providers", generic(`IT Nope ${suffix}`))).status).toBe(403);
    expect(
      (await auditor.post("/api/email-domains", { domain: `nope-${suffix}.example.com`, providerId: providers[0], isActive: true })).status,
    ).toBe(403);

    const id = providers.pop()!;
    expect((await admin.del(`/api/identity-providers/${id}`)).status).toBe(204);
    expect((await admin.get(`/api/identity-providers/${id}`)).status).toBe(404);
  });
});
