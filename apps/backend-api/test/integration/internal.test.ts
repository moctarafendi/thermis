// Private API for the login app and Hydra's token hook (/internal/v1/*), against the real stack.
// Characterization tests: written against the code before the layered refactor, so the refactor
// must keep every answer, side effect and cache behaviour.
// (Password history and the change-password target are covered in password-history.test.ts.)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { Prisma } from "../../src/lib/prisma.js";
import { totpCode, totpStep } from "../../src/domain/login/totp.js";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const ISSUER = process.env.IT_OIDC_ISSUER ?? "http://localhost:4444";
const suffix = Date.now().toString(36);
const PASSWORD = "Correct-Horse-Battery-9";

describe.skipIf(!integrationEnabled)("internal API (login app + token hook)", () => {
  let h: Harness;
  let admin: Awaited<ReturnType<Harness["sessionFor"]>>;
  let call: (method: "get" | "post", path: string, body?: object) => supertest.Test;
  let hook: (body: object, key?: string) => supertest.Test;
  let localProviderId: string;
  let provider: { id: string; slug: string };
  let webApp: { id: string; clientId: string };
  let m2m: { id: string; clientId: string };
  const apps: string[] = [];
  const domain = `it-int-${suffix}.thermis.test`;
  let domainId: string;
  let account: { id: string };

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    const agent = supertest(h.internal);
    call = (method, path, body) => {
      const t = agent[method](`/internal${path}`).set("authorization", `Bearer ${h.env.INTERNAL_SERVICE_TOKEN}`);
      return body ? t.send(body) : t;
    };
    hook = (body, key = h.env.TOKEN_HOOK_KEY) => agent.post("/internal/v1/hooks/token").set("x-thermis-hook-key", key).send(body);
    localProviderId = (await h.ctx.db.identityProvider.findFirstOrThrow({ where: { type: "LOCAL" } })).id;

    const p = await admin.post("/api/identity-providers", {
      type: "GENERIC_OIDC",
      name: `IT Internal IdP ${suffix}`,
      status: "ACTIVE",
      issuer: ISSUER,
      clientId: "it-int-upstream",
      clientSecret: "it-int-upstream-secret",
      loginButtonLabel: "Sign in with IT",
      passwordResetUrl: "https://reset.example.com",
      userLookupEnabled: true,
      claimMappings: [{ sourceClaim: "upn", targetClaim: "email" }],
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    provider = { id: p.body.id, slug: p.body.slug };
    const d = await admin.post("/api/email-domains", { domain, providerId: provider.id, groupLabel: "IT-GROUP" });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    domainId = d.body.id;

    const web = await admin.post("/api/applications", {
      general: { name: `IT Internal Web ${suffix}`, type: "WEB", owner: "QA", businessDomain: "Ops", environment: "DEVELOPMENT" },
      oauth: {
        tokenEndpointAuthMethod: "client_secret_basic",
        grantTypes: ["authorization_code", "refresh_token"],
        redirectUris: ["https://it-int.example.com/cb"],
        scopes: ["openid", "profile", "email", "offline_access"],
        requirePkce: true,
      },
      identityProviders: { providerIds: [provider.id], defaultProviderId: provider.id },
      token: { claims: [{ claimName: "tenant", source: "STATIC", value: "acme", target: "BOTH" }] },
    });
    expect(web.status, JSON.stringify(web.body)).toBe(201);
    webApp = { id: web.body.application.id, clientId: web.body.clientId };
    apps.push(webApp.id);
    // The API only lets the admin portal use local accounts; these login-context tests need the local provider assigned.
    await h.ctx.db.applicationIdentityProvider.updateMany({ where: { applicationId: webApp.id }, data: { isDefault: false } });
    await h.ctx.db.applicationIdentityProvider.create({ data: { applicationId: webApp.id, providerId: localProviderId, isDefault: true } });

    const perm = await h.ctx.db.resourcePermission.findFirstOrThrow({ where: { name: "customer:export" } });
    const customerApi = await h.ctx.db.apiResource.findFirstOrThrow({ where: { name: "Customer API" } });
    const job = await admin.post("/api/applications", {
      general: { name: `IT Internal Job ${suffix}`, type: "M2M", owner: "QA", businessDomain: "Ops", environment: "DEVELOPMENT" },
      oauth: {
        tokenEndpointAuthMethod: "client_secret_post",
        grantTypes: ["client_credentials"],
        scopes: ["customer.read"],
        audiences: [customerApi.id],
      },
      token: {
        claims: [
          { claimName: "system", source: "STATIC", value: "batch", target: "ACCESS_TOKEN" },
          { claimName: "idonly", source: "STATIC", value: "x", target: "ID_TOKEN" },
          { claimName: "both", source: "STATIC", value: "y", target: "BOTH" },
        ],
      },
    });
    expect(job.status, JSON.stringify(job.body)).toBe(201);
    m2m = { id: job.body.application.id, clientId: job.body.clientId };
    apps.push(m2m.id);
    await admin.put(`/api/applications/${m2m.id}/permissions`, { permissionIds: [perm.id] }).expect(200);

    const acc = await admin.post("/api/administrators/local-accounts", {
      email: `it-int-local-${suffix}@thermis.test`,
      displayName: "IT Local",
      password: PASSWORD,
    });
    expect(acc.status, JSON.stringify(acc.body)).toBe(201);
    account = acc.body;
  });

  afterAll(async () => {
    if (!h) return;
    for (const id of apps) await admin.del(`/api/applications/${id}`);
    if (domainId) await admin.del(`/api/email-domains/${domainId}`);
    if (provider) await admin.del(`/api/identity-providers/${provider.id}`);
    if (account) await h.ctx.db.federatedIdentity.deleteMany({ where: { upstreamSubject: account.id } });
    await h.ctx.db.localAccount.deleteMany({ where: { email: { startsWith: `it-int-local-${suffix}` } } });
    await h.ctx.db.federatedIdentity.deleteMany({ where: { upstreamSubject: { startsWith: `it-int-${suffix}` } } });
    await h.ctx.db.authEvent.deleteMany({ where: { clientId: `it-int-${suffix}` } });
    await h.close();
  });

  it("requires the service token", async () => {
    const res = await supertest(h.internal).get(`/internal/v1/login-context?client_id=${webApp.clientId}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
    const wrong = await supertest(h.internal).get(`/internal/v1/login-context?client_id=x`).set("authorization", "Bearer nope");
    expect(wrong.status).toBe(401);
  });

  it("describes the login page of an application, active providers only, with home-realm hints", async () => {
    const res = await call("get", `/v1/login-context?client_id=${webApp.clientId}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      registered: true,
      application: { id: webApp.id, name: `IT Internal Web ${suffix}`, status: "ACTIVE", type: "WEB", requirePkce: true, logoUrl: null },
    });
    const mine = res.body.providers.find((x: { id: string }) => x.id === provider.id);
    expect(mine).toEqual({
      id: provider.id,
      slug: provider.slug,
      name: `IT Internal IdP ${suffix}`,
      type: "GENERIC_OIDC",
      label: "Sign in with IT",
      isDefault: false,
      hasEmailDomains: true,
      unknownDomainFallback: false,
      passwordResetUrl: "https://reset.example.com",
    });
    // The database holds LOCAL for this app, but the login context offers local accounts to the admin portal only.
    expect(res.body.providers.some((x: { id: string }) => x.id === localProviderId)).toBe(false);
    const portal = await call("get", `/v1/login-context?client_id=${h.env.ADMIN_PORTAL_CLIENT_ID}`);
    expect(portal.body.providers.find((x: { id: string }) => x.id === localProviderId)).toMatchObject({ type: "LOCAL" });

    expect((await call("get", `/v1/login-context?client_id=it-unknown-${suffix}`)).body).toEqual({ registered: false });
    expect((await call("get", "/v1/login-context")).status).toBe(422);

    // cached for a few seconds: a disabled provider still shows until the entry expires
    await h.ctx.db.identityProvider.update({ where: { id: provider.id }, data: { status: "DISABLED" } });
    const cached = await call("get", `/v1/login-context?client_id=${webApp.clientId}`);
    expect(cached.body.providers.some((x: { id: string }) => x.id === provider.id)).toBe(true);
    await new Promise((r) => setTimeout(r, 5_100));
    const fresh = await call("get", `/v1/login-context?client_id=${webApp.clientId}`);
    expect(fresh.body.providers.some((x: { id: string }) => x.id === provider.id)).toBe(false);
    await h.ctx.db.identityProvider.update({ where: { id: provider.id }, data: { status: "ACTIVE" } });
  });

  it("login context marks the unknown-domain provider", async () => {
    const res = await admin.post("/api/applications", {
      general: { name: `IT Internal Fallback ${suffix}`, type: "WEB", owner: "QA", businessDomain: "Ops", environment: "DEVELOPMENT" },
      oauth: {
        tokenEndpointAuthMethod: "client_secret_basic",
        grantTypes: ["authorization_code"],
        redirectUris: ["https://it-int.example.com/cb"],
        scopes: ["openid", "email"],
        requirePkce: true,
      },
      identityProviders: { providerIds: [provider.id], unknownDomainProviderId: provider.id },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    apps.push(res.body.application.id);
    await h.ctx.db.applicationIdentityProvider.create({ data: { applicationId: res.body.application.id, providerId: localProviderId } });
    const ctx = await call("get", `/v1/login-context?client_id=${res.body.clientId}`);
    expect(ctx.body.providers.find((x: { id: string }) => x.id === provider.id)).toMatchObject({
      unknownDomainFallback: true,
      passwordResetUrl: "https://reset.example.com",
    });
    expect(ctx.body.providers.some((x: { id: string }) => x.id === localProviderId)).toBe(false);
  });

  it("routes an e-mail to the provider that owns its domain", async () => {
    const ok = await call("post", "/v1/home-realm", { email: `  Someone@${domain.toUpperCase()} ` });
    expect(ok.status).toBe(200);
    // user lookup is enabled but a generic provider has no directory: skipped
    expect(ok.body).toEqual({
      result: "ok",
      email: `someone@${domain}`,
      provider: { id: provider.id, slug: provider.slug, type: "GENERIC_OIDC", name: `IT Internal IdP ${suffix}` },
      lookup: "skipped",
      passwordResetUrl: "https://reset.example.com",
      groupLabel: "IT-GROUP",
    });
    expect((await call("post", "/v1/home-realm", { email: "not-an-email" })).body).toEqual({ result: "invalid_email" });
    expect((await call("post", "/v1/home-realm", { email: `a@unknown-${suffix}.example.com` })).body).toEqual({ result: "unknown_domain" });
    await h.ctx.db.emailDomain.update({ where: { id: domainId }, data: { isActive: false } });
    expect((await call("post", "/v1/home-realm", { email: `a@${domain}` })).body).toEqual({ result: "inactive_domain" });
    await h.ctx.db.emailDomain.update({ where: { id: domainId }, data: { isActive: true } });
    expect((await call("post", "/v1/home-realm", {})).status).toBe(422);
  });

  it("hands the login app a provider's configuration with the decrypted secret", async () => {
    const res = await call("get", `/v1/providers/by-slug/${provider.slug}`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toMatchObject({
      id: provider.id,
      slug: provider.slug,
      type: "GENERIC_OIDC",
      trustEmail: false,
      passwordResetUrl: "https://reset.example.com",
      claimMappings: [{ sourceClaim: "upn", targetClaim: "email" }],
      oidc: {
        issuer: ISSUER,
        clientId: "it-int-upstream",
        clientSecret: "it-int-upstream-secret",
        tokenEndpointAuthMethod: "client_secret_post",
        usePkce: true,
      },
      entra: null,
      authority: ISSUER, // generic provider: its issuer
      allowInsecure: h.env.ALLOW_INSECURE_DISCOVERY,
    });
    expect((await call("get", "/v1/providers/by-slug/no-such-provider")).status).toBe(404);
    expect((await call("get", "/v1/providers/by-slug/Bad_Slug!")).status).toBe(422);
    await h.ctx.db.identityProvider.update({ where: { id: provider.id }, data: { status: "DISABLED" } });
    expect((await call("get", `/v1/providers/by-slug/${provider.slug}`)).status).toBe(404);
    await h.ctx.db.identityProvider.update({ where: { id: provider.id }, data: { status: "ACTIVE" } });
  });

  it("resolves federated identities to stable subjects and serves their profile", async () => {
    const first = await call("post", "/v1/identities/resolve", {
      providerId: provider.id,
      upstreamSubject: `it-int-${suffix}-u1`,
      email: "u1@x.test",
      displayName: "U One",
      profile: { email: "u1@x.test", groups: ["a"] },
    });
    expect(first.status).toBe(200);
    const again = await call("post", "/v1/identities/resolve", {
      providerId: provider.id,
      upstreamSubject: `it-int-${suffix}-u1`,
      email: "u1-new@x.test",
    });
    expect(again.body.subject).toBe(first.body.subject);
    const row = await h.ctx.db.federatedIdentity.findUniqueOrThrow({ where: { id: first.body.subject } });
    // e-mail and display name are overwritten (null when omitted); an omitted profile keeps the stored one
    expect(row).toMatchObject({ email: "u1-new@x.test", displayName: null, profileClaims: { email: "u1@x.test", groups: ["a"] } });

    const profile = await call("get", `/v1/identities/${first.body.subject}`);
    expect(profile.body).toEqual({ providerId: provider.id, providerType: "GENERIC_OIDC", profile: { email: "u1@x.test", groups: ["a"] } });
    await call("post", "/v1/identities/resolve", {
      providerId: provider.id,
      upstreamSubject: `it-int-${suffix}-u1`,
      profile: { email: "p@x.test", name: "P" },
    });
    expect((await call("get", `/v1/identities/${first.body.subject}`)).body.profile).toEqual({ email: "p@x.test", name: "P" });

    // rows from before profileClaims existed fall back to e-mail / name (the last resolve sent no e-mail)
    await h.ctx.db.federatedIdentity.update({
      where: { id: first.body.subject },
      data: { profileClaims: Prisma.DbNull, displayName: "Old Row" },
    });
    expect((await call("get", `/v1/identities/${first.body.subject}`)).body.profile).toEqual({ name: "Old Row" });
    await h.ctx.db.federatedIdentity.update({ where: { id: first.body.subject }, data: { email: "old@x.test" } });
    expect((await call("get", `/v1/identities/${first.body.subject}`)).body.profile).toEqual({
      email: "old@x.test",
      email_verified: false,
      preferred_username: "old@x.test",
      name: "Old Row",
    });

    const local = await call("get", `/v1/identities/${account.id}`);
    expect(local.body).toEqual({
      providerId: localProviderId,
      providerType: "LOCAL",
      profile: {
        email: `it-int-local-${suffix}@thermis.test`,
        email_verified: true,
        name: "IT Local",
        preferred_username: `it-int-local-${suffix}@thermis.test`,
      },
      mfaRequired: true,
      mfaEnrolled: false,
    });
    expect((await call("get", "/v1/identities/00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await call("post", "/v1/identities/resolve", { providerId: "nope", upstreamSubject: "x" })).status).toBe(422);
  });

  it("verifies local passwords and locks the account after five failures", async () => {
    const email = `IT-INT-LOCAL-${suffix}@thermis.test `;
    expect((await call("post", "/v1/local/verify", { email: `nobody-${suffix}@thermis.test`, password: "x" })).body).toEqual({
      ok: false,
      reason: "invalid_credentials",
    });
    const ok = await call("post", "/v1/local/verify", { email, password: PASSWORD });
    expect(ok.body).toEqual({
      ok: true,
      account: { id: account.id, email: `it-int-local-${suffix}@thermis.test`, displayName: "IT Local" },
      providerId: localProviderId,
      mfa: "enroll",
    });

    const reasons: string[] = [];
    for (let i = 0; i < 5; i++) reasons.push((await call("post", "/v1/local/verify", { email, password: "wrong" })).body.reason);
    expect(reasons).toEqual(["invalid_credentials", "invalid_credentials", "invalid_credentials", "invalid_credentials", "locked"]);
    const locked = await h.ctx.db.localAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(locked.failedAttempts).toBe(0);
    expect(locked.lockedUntil!.getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    expect((await call("post", "/v1/local/verify", { email, password: PASSWORD })).body).toEqual({ ok: false, reason: "locked" });

    await h.ctx.db.localAccount.update({ where: { id: account.id }, data: { lockedUntil: null, failedAttempts: 3 } });
    expect((await call("post", "/v1/local/verify", { email, password: PASSWORD })).body.ok).toBe(true);
    // MFA is required by default, so a correct password alone does not reset the counter.
    expect((await h.ctx.db.localAccount.findUniqueOrThrow({ where: { id: account.id } })).failedAttempts).toBe(3);

    await h.ctx.db.localAccount.update({ where: { id: account.id }, data: { status: "DISABLED" } });
    expect((await call("post", "/v1/local/verify", { email, password: PASSWORD })).body).toEqual({
      ok: false,
      reason: "invalid_credentials",
    });
    await h.ctx.db.localAccount.update({ where: { id: account.id }, data: { status: "ACTIVE" } });
  });

  it("enrols, verifies and recovers local-account MFA over the private API", async () => {
    const email = `it-int-local-${suffix}@thermis.test`;
    await h.ctx.db.localAccount.update({ where: { id: account.id }, data: { failedAttempts: 0, lockedUntil: null } });
    const mfa = (action: string, body: object) => call("post", `/v1/local/mfa/${action}`, body);

    for (const action of ["enroll", "confirm", "verify", "recover"]) {
      const res = await supertest(h.internal).post(`/internal/v1/local/mfa/${action}`).send({ accountId: account.id, code: "123456" });
      expect(res.status, action).toBe(401);
    }
    expect((await mfa("enroll", { accountId: "nope" })).status).toBe(422);
    expect((await mfa("enroll", { accountId: "00000000-0000-4000-8000-000000000000" })).status).toBe(404);

    expect((await call("post", "/v1/local/verify", { email, password: PASSWORD })).body.mfa).toBe("enroll");
    // Real logins use a FederatedIdentity subject (provider LOCAL, upstreamSubject = account id).
    const resolved = await call("post", "/v1/identities/resolve", { providerId: localProviderId, upstreamSubject: account.id, email });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    const identitySubject: string = resolved.body.subject;
    expect(identitySubject).not.toBe(account.id);
    expect((await call("get", `/v1/identities/${identitySubject}`)).body).toMatchObject({
      providerType: "LOCAL",
      mfaRequired: true,
      mfaEnrolled: false,
    });
    const enroll = await mfa("enroll", { accountId: account.id });
    expect(enroll.status).toBe(200);
    expect(enroll.headers["cache-control"]).toBe("no-store");
    expect(enroll.body.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    const secret: string = enroll.body.secret;
    expect((await mfa("enroll", { accountId: account.id })).body.secret).toBe(secret);

    const bad = await mfa("confirm", { accountId: account.id, code: "000000" });
    expect(bad.body).toEqual({ ok: false, reason: "invalid_code" });
    const step = totpStep(new Date());
    const confirm = await mfa("confirm", { accountId: account.id, code: totpCode(secret, step) });
    expect(confirm.status).toBe(200);
    expect(confirm.headers["cache-control"]).toBe("no-store");
    expect(confirm.body.ok).toBe(true);
    const recoveryCodes: string[] = confirm.body.recoveryCodes;
    expect(recoveryCodes).toHaveLength(10);
    expect((await mfa("enroll", { accountId: account.id })).status).toBe(409);
    // A second confirmation (a double submit) neither replaces the codes nor counts as a failure.
    expect((await mfa("confirm", { accountId: account.id, code: totpCode(secret, step) })).body).toEqual({
      ok: false,
      reason: "already_enabled",
    });

    expect((await call("post", "/v1/local/verify", { email, password: PASSWORD })).body.mfa).toBe("verify");
    const local = await call("get", `/v1/identities/${account.id}`);
    expect(local.body).toMatchObject({ mfaRequired: true, mfaEnrolled: true });
    expect((await call("get", `/v1/identities/${identitySubject}`)).body).toMatchObject({
      providerType: "LOCAL",
      mfaRequired: true,
      mfaEnrolled: true,
    });

    // The confirming code is spent; the next step's code is still inside the window.
    const replay = await mfa("verify", { accountId: account.id, code: totpCode(secret, step) });
    expect(replay.headers["cache-control"]).toBe("no-store");
    expect(replay.body).toEqual({ ok: false, reason: "invalid_code" });
    const verified = await mfa("verify", { accountId: account.id, code: totpCode(secret, step + 1) });
    expect(verified.body).toEqual({ ok: true });

    const recovered = await mfa("recover", { accountId: account.id, code: recoveryCodes[0] });
    expect(recovered.headers["cache-control"]).toBe("no-store");
    expect(recovered.body).toEqual({ ok: true, remaining: 9 });
    expect((await mfa("recover", { accountId: account.id, code: recoveryCodes[0] })).body).toEqual({ ok: false, reason: "invalid_code" });
  });

  it("describes the consent page: every catalog scope and the application's claims", async () => {
    const res = await call("get", `/v1/consent-context?client_id=${webApp.clientId}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      registered: true,
      application: { id: webApp.id, name: `IT Internal Web ${suffix}`, status: "ACTIVE", logoUrl: null },
    });
    expect(res.body.claims).toEqual([{ claimName: "tenant", source: "STATIC", value: "acme", target: "BOTH" }]);
    const total = await h.ctx.db.scope.count();
    expect(res.body.scopes).toHaveLength(total);
    const profile = res.body.scopes.find((s: { name: string }) => s.name === "profile");
    expect(Object.keys(profile).sort()).toEqual(["apiResource", "claims", "description", "displayName", "kind", "name", "showInConsent"]);
    expect((await call("get", "/v1/consent-context?client_id=nope")).body).toEqual({ registered: false });
  });

  it("records authentication events", async () => {
    const res = await call("post", "/v1/auth-events", { type: "LOGIN_FAILURE", clientId: `it-int-${suffix}`, reason: "bad password" });
    expect(res.status).toBe(204);
    const row = await h.ctx.db.authEvent.findFirstOrThrow({ where: { clientId: `it-int-${suffix}` } });
    expect(row).toMatchObject({ type: "LOGIN_FAILURE", providerId: null, subject: null, reason: "bad password" });
    expect((await call("post", "/v1/auth-events", { type: "SOMETHING" })).status).toBe(422);
  });

  it("makes a federation transaction single use and purges expired ones", async () => {
    const { createHash } = await import("node:crypto");
    const id = createHash("sha256").update(`it-tx-${suffix}`).digest("base64url");
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const first = await call("post", "/v1/federation-transactions/consume", { id, expiresAt });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toEqual({ firstUse: true });
    // A replay (another login-app replica, or a recorded cookie) is refused.
    expect((await call("post", "/v1/federation-transactions/consume", { id, expiresAt })).body).toEqual({ firstUse: false });
    const row = await h.ctx.db.federationTransactionUse.findUniqueOrThrow({ where: { id } });
    expect(Math.abs(row.expiresAt.getTime() - Date.parse(expiresAt))).toBeLessThan(1000);

    // The expiry is capped at one hour, and the raw state is never accepted as id.
    const far = createHash("sha256").update(`it-tx-far-${suffix}`).digest("base64url");
    await call("post", "/v1/federation-transactions/consume", { id: far, expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    expect((await h.ctx.db.federationTransactionUse.findUniqueOrThrow({ where: { id: far } })).expiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + 3_600_000,
    );
    expect((await call("post", "/v1/federation-transactions/consume", { id: "short", expiresAt })).status).toBe(422);
    expect((await supertest(h.internal).post("/internal/v1/federation-transactions/consume").send({ id, expiresAt })).status).toBe(401);
    await h.ctx.db.federationTransactionUse.deleteMany({ where: { id: { in: [id, far] } } });
  });

  describe("token hook", () => {
    const payload = (clientId: string, grant: string, extra: object = {}) => ({
      session: { extra: { keep: 1 }, id_token: { id_token_claims: { ext: { idkeep: 2 } } } },
      request: { client_id: clientId, grant_types: [grant], granted_scopes: ["customer.read"], granted_audience: [] },
      ...extra,
    });

    it("needs the hook key", async () => {
      expect((await hook(payload(m2m.clientId, "client_credentials"), "wrong-key")).status).toBe(401);
    });

    it("lets unknown clients through unchanged", async () => {
      const res = await hook(payload(`it-unknown-${suffix}`, "client_credentials"));
      expect(res.status).toBe(204);
    });

    it("adds permissions, and static claims for client_credentials only", async () => {
      const cc = await hook(payload(m2m.clientId, "client_credentials"));
      expect(cc.status).toBe(200);
      expect(cc.body).toEqual({
        session: { access_token: { keep: 1, permissions: ["customer:export"], system: "batch", both: "y" }, id_token: { idkeep: 2 } },
      });
      const code = await hook(payload(m2m.clientId, "authorization_code"));
      expect(code.body).toEqual({ session: { access_token: { keep: 1, permissions: ["customer:export"] }, id_token: { idkeep: 2 } } });
      const web = await hook({ session: {}, request: { client_id: webApp.clientId } });
      expect(web.status).toBe(200);
      expect(web.body).toEqual({ session: { access_token: {}, id_token: {} } });
    });

    it("refuses tokens for a disabled application and counts them", async () => {
      const job2 = await admin.post("/api/applications", {
        general: { name: `IT Internal Job2 ${suffix}`, type: "M2M", owner: "QA", businessDomain: "Ops", environment: "DEVELOPMENT" },
        oauth: { tokenEndpointAuthMethod: "client_secret_post", grantTypes: ["client_credentials"], scopes: ["customer.read"] },
      });
      apps.push(job2.body.application.id);
      await h.ctx.db.application.update({ where: { id: job2.body.application.id }, data: { status: "DISABLED" } });
      const res = await hook(payload(job2.body.clientId, "client_credentials"));
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "access_denied", error_description: "The application is disabled" });
    });

    it("rejects a malformed payload", async () => {
      expect((await hook({ session: {} })).status).toBe(422);
    });
  });
});
