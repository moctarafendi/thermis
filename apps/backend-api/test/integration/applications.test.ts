import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

describe.skipIf(!integrationEnabled)("applications against live Hydra", () => {
  let h: Harness;
  let admin: Awaited<ReturnType<Harness["sessionFor"]>>;
  let auditor: Awaited<ReturnType<Harness["sessionFor"]>>;
  let localProviderId: string;
  // A provider the test applications may use: local accounts are reserved for the admin portal.
  let providerId: string;
  const created: string[] = [];

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    auditor = await h.sessionFor("AUDITOR", "it-auditor@thermis.test");
    localProviderId = (await h.ctx.db.identityProvider.findUniqueOrThrow({ where: { slug: "local" } })).id;
    providerId = (
      await h.ctx.db.identityProvider.create({
        data: { name: "IT Apps IdP", slug: `it-apps-${Date.now().toString(36)}`, type: "AZURE_AD_B2C", status: "DRAFT" },
      })
    ).id;
  });

  afterAll(async () => {
    for (const id of created) await admin.del(`/api/applications/${id}`);
    if (providerId) await h?.ctx.db.identityProvider.delete({ where: { id: providerId } }).catch(() => undefined);
    await h?.close();
  });

  const webApp = (name: string) => ({
    general: { name, type: "WEB", owner: "QA", businessDomain: "Customer", environment: "DEVELOPMENT" },
    oauth: {
      tokenEndpointAuthMethod: "client_secret_basic",
      grantTypes: ["authorization_code", "refresh_token"],
      redirectUris: ["https://app.example.com/callback"],
      postLogoutRedirectUris: ["https://app.example.com/"],
      scopes: ["openid", "profile", "email", "offline_access", "customer.read"],
      requireConsent: true,
      requirePkce: true,
    },
    identityProviders: { providerIds: [providerId], defaultProviderId: providerId },
    token: { accessTokenTtl: 1200, claims: [{ claimName: "tenant", source: "STATIC", value: "acme", target: "BOTH" }] },
  });

  it("registers a confidential web app in Hydra and returns the secret exactly once", async () => {
    const res = await admin.post("/api/applications", webApp("IT Web App"));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    created.push(res.body.application.id);
    expect(res.body.clientId).toMatch(/[0-9a-f-]{36}/);
    expect(res.body.clientSecret).toBeTruthy();
    // /connect/token when the OIDC gateway is reachable, Hydra's native /oauth2/token otherwise
    expect(res.body.endpoints.tokenEndpoint).toMatch(/\/(connect|oauth2)\/token$/);

    const hydra = await h.ctx.hydra.getClient(res.body.clientId);
    expect(hydra?.grant_types?.sort()).toEqual(["authorization_code", "refresh_token"]);
    expect(hydra?.scope).toContain("customer.read");
    expect(hydra?.authorization_code_grant_access_token_lifespan).toMatch(/20m|1200s/);
    expect(hydra?.skip_consent).toBe(false);

    const detail = await admin.get(`/api/applications/${res.body.application.id}`);
    expect(detail.body.sync.status).toBe("IN_SYNC");
    expect(JSON.stringify(detail.body)).not.toContain(res.body.clientSecret);
  });

  it("creates public SPA clients without secrets", async () => {
    const res = await admin.post("/api/applications", {
      ...webApp("IT SPA"),
      general: { ...webApp("").general, name: "IT SPA", type: "SPA" },
      oauth: { ...webApp("").oauth, tokenEndpointAuthMethod: "none", allowedCorsOrigins: ["https://app.example.com"] },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    created.push(res.body.application.id);
    expect(res.body.clientSecret).toBeNull();
    const hydra = await h.ctx.hydra.getClient(res.body.clientId);
    expect(hydra?.token_endpoint_auth_method).toBe("none");
    expect(hydra?.allowed_cors_origins).toEqual(["https://app.example.com"]);
  });

  it("refuses the local account provider on a registered application", async () => {
    const res = await admin.post("/api/applications", {
      ...webApp("IT Local Refused"),
      identityProviders: { providerIds: [localProviderId], defaultProviderId: localProviderId },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.details[0].path).toBe("identityProviders.providerIds.0");
  });

  it("flags the admin portal application, which keeps its local account provider on update", async () => {
    const portal = await h.ctx.db.application.findFirstOrThrow({ where: { oauthClient: { hydraClientId: h.env.ADMIN_PORTAL_CLIENT_ID } } });
    const detail = await admin.get(`/api/applications/${portal.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.isAdminPortal).toBe(true);
    expect(detail.body.identityProviders.providerIds).toContain(localProviderId);

    const upd = await admin.put(`/api/applications/${portal.id}`, {
      general: detail.body.general,
      oauth: detail.body.oauth,
      identityProviders: detail.body.identityProviders,
      token: detail.body.token,
      version: detail.body.version,
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.isAdminPortal).toBe(true);

    const other = await admin.post("/api/applications", webApp("IT Not Portal"));
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    created.push(other.body.application.id);
    expect(other.body.application.isAdminPortal).toBe(false);
  });

  it("rejects invalid profiles before touching Hydra", async () => {
    const res = await admin.post("/api/applications", {
      ...webApp("Bad"),
      oauth: { ...webApp("").oauth, redirectUris: ["http://evil.example.com/cb"] },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.details[0].path).toBe("oauth.redirectUris.0");
  });

  it("updates with optimistic locking, keeps the secret, and records history", async () => {
    const reg = await admin.post("/api/applications", webApp("IT Update"));
    created.push(reg.body.application.id);
    const id = reg.body.application.id;
    const body = { ...webApp("IT Update renamed"), version: reg.body.application.version };
    body.oauth.redirectUris = ["https://app.example.com/callback", "https://app.example.com/cb2"];
    const upd = await admin.put(`/api/applications/${id}`, body);
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.oauth.redirectUris).toHaveLength(2);
    const stale = await admin.put(`/api/applications/${id}`, body);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("VERSION_CONFLICT");

    // the original secret still authenticates after the update (PUT without client_secret keeps it)
    const cc = await supertest(h.env.HYDRA_PUBLIC_URL)
      .post("/oauth2/token")
      .auth(reg.body.clientId, reg.body.clientSecret)
      .type("form")
      .send({ grant_type: "authorization_code", code: "invalid", redirect_uri: "https://app.example.com/callback" });
    expect(cc.body.error).toBe("invalid_grant");

    const history = await admin.get(`/api/applications/${id}/history`);
    expect(history.body.map((x: { version: number }) => x.version)).toEqual([2, 1]);
  });

  it("issues client_credentials tokens with permissions, rotates the secret and blocks disabled apps via the token hook", async () => {
    const perm = await h.ctx.db.resourcePermission.findFirstOrThrow({ where: { name: "customer:export" } });
    const customerApi = await h.ctx.db.apiResource.findFirstOrThrow({ where: { name: "Customer API" } });
    const reg = await admin.post("/api/applications", {
      general: { name: "IT Batch Job", type: "M2M", owner: "QA", businessDomain: "Customer", environment: "DEVELOPMENT" },
      oauth: {
        tokenEndpointAuthMethod: "client_secret_post",
        grantTypes: ["client_credentials"],
        scopes: ["customer.read"],
        audiences: [customerApi.id],
      },
      token: { accessTokenStrategy: "jwt", claims: [{ claimName: "system", source: "STATIC", value: "batch", target: "ACCESS_TOKEN" }] },
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    const id = reg.body.application.id;
    created.push(id);
    await admin.put(`/api/applications/${id}/permissions`, { permissionIds: [perm.id] }).expect(200);

    const token = (secret: string) =>
      supertest(h.env.HYDRA_PUBLIC_URL).post("/oauth2/token").type("form").send({
        grant_type: "client_credentials",
        client_id: reg.body.clientId,
        client_secret: secret,
        scope: "customer.read",
        audience: customerApi.audience,
      });

    // token hook runs on the separately started API process (port 4001)
    const ok = await token(reg.body.clientSecret);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const claims = JSON.parse(Buffer.from(ok.body.access_token.split(".")[1], "base64url").toString());
    expect(claims.ext?.permissions ?? claims.permissions).toEqual(["customer:export"]);
    expect(claims.ext?.system ?? claims.system).toBe("batch");
    expect(claims.aud).toContain(customerApi.audience);

    const rotated = await admin.post(`/api/applications/${id}/rotate-secret`);
    expect(rotated.status).toBe(200);
    expect((await token(reg.body.clientSecret)).status).toBe(401);
    expect((await token(rotated.body.clientSecret)).status).toBe(200);

    const dis = await admin.post(`/api/applications/${id}/disable`, { reason: "integration test" });
    expect(dis.status, JSON.stringify(dis.body)).toBe(200);
    await new Promise((r) => setTimeout(r, 5_500)); // token hook status cache TTL
    const denied = await token(rotated.body.clientSecret);
    expect(denied.status).toBeGreaterThanOrEqual(400);
    await admin.post(`/api/applications/${id}/enable`).expect(200);
  }, 30_000);

  describe("unknown-domain provider", () => {
    const extra: string[] = [];
    afterAll(async () => {
      for (const id of extra) await h.ctx.db.identityProvider.delete({ where: { id } }).catch(() => undefined);
    });
    const draftProvider = async (name: string) => {
      const p = await h.ctx.db.identityProvider.create({
        data: { name, slug: `it-udp-${name.toLowerCase()}-${Date.now().toString(36)}`, type: "AZURE_AD_B2C", status: "DRAFT" },
      });
      extra.push(p.id);
      return p.id;
    };
    const withProviders = (name: string, providerIds: string[], unknownDomainProviderId: string) => ({
      ...webApp(name),
      identityProviders: { providerIds, defaultProviderId: providerId, unknownDomainProviderId },
    });
    let appId: string;
    let a: string;
    let b: string;

    it("stores and returns the unknown-domain provider", async () => {
      a = await draftProvider("A");
      b = await draftProvider("B");
      const res = await admin.post("/api/applications", withProviders("IT Unknown Domain", [providerId, a, b], b));
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      appId = res.body.application.id;
      created.push(appId);
      const detail = await admin.get(`/api/applications/${appId}`);
      expect(detail.body.identityProviders.unknownDomainProviderId).toBe(b);
      const history = await admin.get(`/api/applications/${appId}/history`);
      expect(history.body[0].snapshot.application.identityProviders.unknownDomainProviderId).toBe(b);
    });

    it("keeps at most one unknown-domain provider", async () => {
      const detail = await admin.get(`/api/applications/${appId}`);
      const upd = await admin.put(`/api/applications/${appId}`, {
        ...withProviders("IT Unknown Domain", [providerId, a, b], a),
        version: detail.body.version,
      });
      expect(upd.status, JSON.stringify(upd.body)).toBe(200);
      const rows = await h.ctx.db.applicationIdentityProvider.findMany({ where: { applicationId: appId, isUnknownDomainFallback: true } });
      expect(rows.map((r) => r.providerId)).toEqual([a]);
      expect((await admin.get(`/api/applications/${appId}`)).body.identityProviders.unknownDomainProviderId).toBe(a);
      const history = await admin.get(`/api/applications/${appId}/history`);
      expect(history.body[0].changeSummary).toContain("unknownDomainProvider");
    });
  });

  it("enforces RBAC: auditors can read but not write", async () => {
    expect((await auditor.get("/api/applications")).status).toBe(200);
    const res = await auditor.post("/api/applications", webApp("Nope"));
    expect(res.status).toBe(403);
  });

  it("rejects mutations without a CSRF token", async () => {
    const res = await admin.rawPost("/api/applications", webApp("CSRF"), { origin: h.env.PORTAL_ORIGIN });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CSRF_FAILED");
  });

  it("never writes secrets into the audit log", async () => {
    const rows = await h.ctx.db.auditLog.findMany({ where: { actorEmail: "it-super@thermis.test" } });
    expect(rows.length).toBeGreaterThan(0);
    const text = JSON.stringify(rows);
    expect(text).not.toMatch(/"client_secret":"(?!\[REDACTED\])/);
  });

  it("reports drift when a client is changed directly in Hydra", async () => {
    const reg = await admin.post("/api/applications", webApp("IT Drift"));
    created.push(reg.body.application.id);
    await h.ctx.hydra.patchClient(reg.body.clientId, [{ op: "replace", path: "/client_name", value: "changed outside" }]);
    const report = await admin.post("/api/reconciliation/run");
    const entry = report.body.drifted.find((d: { applicationId: string }) => d.applicationId === reg.body.application.id);
    expect(entry.fields).toContain("client_name");
    const restored = await admin.post(`/api/reconciliation/applications/${reg.body.application.id}/restore`);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect((await h.ctx.hydra.getClient(reg.body.clientId))?.client_name).toBe("IT Drift");
  });
});
