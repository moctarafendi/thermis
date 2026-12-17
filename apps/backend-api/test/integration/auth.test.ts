// Administrator sign-in through Hydra (the portal is an OAuth client; the API is its BFF).
// The full authorization-code flow runs against the local Hydra; instead of the login app, the
// test accepts the login and consent requests through the Hydra admin API, choosing the subject
// and the ID-token claims. Characterization tests: written against the code before the layered
// refactor, so the refactor must keep every redirect, cookie, session row and audit entry.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createApiApp } from "../../src/app.js";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const suffix = Date.now().toString(36);
const email = (n: string) => `it-auth-${n}-${suffix}@thermis.test`;
const subject = (n: string) => `it-auth-${n}-${suffix}`;

describe.skipIf(!integrationEnabled)("administrator sign-in", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
    const auditor = await h.ctx.db.role.findUniqueOrThrow({ where: { key: "AUDITOR" } });
    const admin = (n: string, data: { subject?: string; status: "INVITED" | "ACTIVE" | "SUSPENDED" }) =>
      h.ctx.db.administrator.create({ data: { email: email(n), displayName: n, ...data, roles: { create: { roleId: auditor.id } } } });
    await admin("invited", { status: "INVITED" });
    await admin("unverified", { status: "INVITED" });
    await admin("invited-suspended", { status: "SUSPENDED" });
    await admin("active", { status: "ACTIVE", subject: subject("active") });
    await admin("suspended", { status: "SUSPENDED", subject: subject("suspended") });
  });

  afterAll(async () => {
    await h?.ctx.db.administrator.deleteMany({ where: { email: { startsWith: "it-auth-", endsWith: `-${suffix}@thermis.test` } } });
    await h?.close();
  });

  /** Starts at /api/auth/login, signs in at Hydra as `sub` with the given claims, returns the callback response. */
  async function signIn(sub: string, claims: Record<string, unknown>, returnTo = "/applications") {
    const login = await supertest(h.app)
      .get(`/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`)
      .set("user-agent", "it-agent");
    expect(login.status).toBe(302);
    const jar = new Map<string, string>();
    const browse = async (url: string) => {
      const res = await fetch(url, { redirect: "manual", headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
      for (const c of res.headers.getSetCookie()) {
        const kv = c.split(";")[0]!;
        jar.set(kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1));
      }
      return new URL(res.headers.get("location")!, url);
    };
    const accept = async (kind: "login" | "consent", challenge: string, body: object) => {
      const res = await fetch(`${h.env.HYDRA_ADMIN_URL}/admin/oauth2/auth/requests/${kind}/accept?${kind}_challenge=${challenge}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { redirect_to: string }).redirect_to;
    };
    const toLogin = await browse(login.headers.location!);
    const toConsent = await browse(await accept("login", toLogin.searchParams.get("login_challenge")!, { subject: sub }));
    const toCallback = await browse(
      await accept("consent", toConsent.searchParams.get("consent_challenge")!, {
        grant_scope: ["openid", "profile", "email"],
        session: { id_token: claims },
      }),
    );
    expect(toCallback.pathname).toBe("/api/auth/callback");
    const state = new URL(login.headers.location!).searchParams.get("state")!;
    const callback = await supertest(h.app).get(`/api/auth/callback${toCallback.search}`).set("user-agent", "it-agent");
    return { callback, state };
  }

  const sessionCookie = (res: supertest.Response) =>
    (res.headers["set-cookie"] as unknown as string[] | undefined)?.find((c) => c.startsWith(`${h.env.SESSION_COOKIE_NAME}=`));
  const lastLoginAudit = (targetName: string) =>
    h.ctx.db.auditLog.findFirstOrThrow({ where: { action: "admin.login", targetName }, orderBy: { createdAt: "desc" } });

  describe("GET /api/auth/login", () => {
    it("redirects to Hydra with PKCE and stores a single-use login transaction", async () => {
      await h.ctx.db.adminLoginTransaction.create({
        data: { id: `it-expired-${suffix}`, codeVerifier: "v", nonce: "n", returnTo: "/", expiresAt: new Date(Date.now() - 1000) },
      });
      const res = await supertest(h.app).get("/api/auth/login?returnTo=/applications?tab=all");
      expect(res.status).toBe(302);
      const url = new URL(res.headers.location!);
      expect(url.pathname).toMatch(/\/oauth2\/auth$|\/connect\/authorize$/);
      expect(Object.fromEntries([...url.searchParams].filter(([k]) => !["state", "nonce", "code_challenge"].includes(k)))).toEqual({
        client_id: h.env.ADMIN_PORTAL_CLIENT_ID,
        redirect_uri: `${h.env.PORTAL_ORIGIN}/api/auth/callback`,
        response_type: "code",
        scope: "openid profile email",
        code_challenge_method: "S256",
      });
      const tx = await h.ctx.db.adminLoginTransaction.findUniqueOrThrow({ where: { id: url.searchParams.get("state")! } });
      expect(tx).toMatchObject({ nonce: url.searchParams.get("nonce"), returnTo: "/applications?tab=all" });
      expect(tx.expiresAt.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
      expect(tx.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);
      // expired transactions are purged on the way
      expect(await h.ctx.db.adminLoginTransaction.count({ where: { id: `it-expired-${suffix}` } })).toBe(0);
    });

    it("only keeps a same-site path as returnTo", async () => {
      for (const unsafe of ["//evil.example.com/x", "https://evil.example.com", "/api/applications", "javascript:alert(1)", "/a b"]) {
        const res = await supertest(h.app).get(`/api/auth/login?returnTo=${encodeURIComponent(unsafe)}`);
        const tx = await h.ctx.db.adminLoginTransaction.findUniqueOrThrow({
          where: { id: new URL(res.headers.location!).searchParams.get("state")! },
        });
        expect(tx.returnTo, unsafe).toBe("/");
      }
      const none = await supertest(h.app).get("/api/auth/login");
      expect(
        (
          await h.ctx.db.adminLoginTransaction.findUniqueOrThrow({
            where: { id: new URL(none.headers.location!).searchParams.get("state")! },
          })
        ).returnTo,
      ).toBe("/");
    });
  });

  describe("GET /api/auth/callback", () => {
    it("maps upstream errors and unknown or expired state to /login?error=…", async () => {
      const go = async (query: string) => (await supertest(h.app).get(`/api/auth/callback${query}`)).headers.location;
      expect(await go("?error=access_denied&state=x")).toBe("/login?error=access_denied");
      expect(await go("?error=server_error")).toBe("/login?error=login_failed");
      expect(await go("")).toBe("/login?error=expired");
      expect(await go(`?code=x&state=unknown-${suffix}`)).toBe("/login?error=expired");

      await h.ctx.db.adminLoginTransaction.create({
        data: { id: `it-old-${suffix}`, codeVerifier: "v", nonce: "n", returnTo: "/", expiresAt: new Date(Date.now() - 1000) },
      });
      expect(await go(`?code=x&state=it-old-${suffix}`)).toBe("/login?error=expired");
      // an expired transaction is left for the purge in /login
      expect(await h.ctx.db.adminLoginTransaction.count({ where: { id: `it-old-${suffix}` } })).toBe(1);
      await h.ctx.db.adminLoginTransaction.delete({ where: { id: `it-old-${suffix}` } });
    });

    it("consumes the transaction even when the code exchange fails", async () => {
      const login = await supertest(h.app).get("/api/auth/login");
      const state = new URL(login.headers.location!).searchParams.get("state")!;
      const res = await supertest(h.app).get(`/api/auth/callback?code=bogus&state=${state}`);
      expect(res.headers.location!).toBe("/login?error=login_failed");
      expect(await h.ctx.db.adminLoginTransaction.count({ where: { id: state } })).toBe(0);
      expect((await supertest(h.app).get(`/api/auth/callback?code=bogus&state=${state}`)).headers.location!).toBe("/login?error=expired");
    });

    it("links an invitation on the first sign-in with a verified e-mail and opens a session", async () => {
      const { callback, state } = await signIn(
        subject("invited"),
        { email: email("Invited").toUpperCase(), email_verified: true },
        "/applications",
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.location!).toBe("/applications");
      expect(await h.ctx.db.adminLoginTransaction.count({ where: { id: state } })).toBe(0);

      const admin = await h.ctx.db.administrator.findUniqueOrThrow({ where: { email: email("invited") } });
      expect(admin).toMatchObject({ subject: subject("invited"), status: "ACTIVE" });
      expect(admin.lastLoginAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);

      const cookie = sessionCookie(callback)!;
      expect(cookie).toBeDefined();
      expect(cookie).toMatch(/; HttpOnly/i);
      expect(cookie).toMatch(/; SameSite=Lax/i);
      expect(cookie).toMatch(/; Path=\//i);
      expect(cookie).toMatch(new RegExp(`; Max-Age=${h.env.SESSION_TTL_MINUTES * 60}`, "i"));
      const sessions = await h.ctx.db.adminSession.findMany({ where: { administratorId: admin.id } });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ userAgent: "it-agent", revokedAt: null, hydraSid: expect.any(String) });
      expect(sessions[0]!.expiresAt.getTime() - Date.now()).toBeGreaterThan((h.env.SESSION_TTL_MINUTES - 1) * 60_000);

      const entry = await lastLoginAudit(admin.email);
      expect(entry).toMatchObject({
        outcome: "SUCCESS",
        targetType: "administrator",
        targetId: admin.id,
        actorId: admin.id,
        actorEmail: admin.email,
        userAgent: "it-agent",
      });

      // the cookie is a working session
      const token = cookie.split(";")[0]!.split("=")[1]!;
      const me = await supertest(h.app).get("/api/auth/me").set("cookie", `${h.env.SESSION_COOKIE_NAME}=${token}`);
      expect(me.status).toBe(200);
      expect(me.headers["cache-control"]).toBe("no-store");
      expect(me.body).toEqual({
        id: admin.id,
        email: admin.email,
        displayName: "invited",
        roles: ["AUDITOR"],
        permissions: expect.arrayContaining(["audit:read"]),
        csrfToken: expect.any(String),
      });
    });

    it("signs in an active administrator by subject, whatever the e-mail claim", async () => {
      const { callback } = await signIn(subject("active"), {});
      expect(callback.headers.location!).toBe("/applications");
      expect(sessionCookie(callback)).toBeDefined();
      expect((await lastLoginAudit(email("active"))).outcome).toBe("SUCCESS");
    });

    it("refuses everyone else and audits why", async () => {
      const refused = async (sub: string, claims: Record<string, unknown>) => {
        const { callback } = await signIn(sub, claims);
        expect(callback.headers.location!).toBe("/login?error=not_authorized");
        expect(sessionCookie(callback)).toBeUndefined();
      };

      await refused(subject("stranger"), { email: email("stranger"), email_verified: true });
      expect(await lastLoginAudit(email("stranger"))).toMatchObject({
        outcome: "FAILURE",
        targetId: null,
        actorId: null,
        details: { reason: "not an administrator", subject: subject("stranger") },
      });

      const suspended = await h.ctx.db.administrator.findUniqueOrThrow({ where: { email: email("suspended") } });
      await refused(subject("suspended"), {});
      // targetName is the e-mail claim, which this sign-in did not have
      const entry = await h.ctx.db.auditLog.findFirstOrThrow({
        where: { action: "admin.login", targetId: suspended.id },
        orderBy: { createdAt: "desc" },
      });
      expect(entry).toMatchObject({
        outcome: "FAILURE",
        targetName: null,
        actorId: suspended.id,
        actorEmail: suspended.email,
        details: { reason: "status SUSPENDED", subject: subject("suspended") },
      });

      // an invitation is not linked without a verified e-mail, nor when it is suspended
      await refused(subject("unverified"), { email: email("unverified"), email_verified: false });
      expect(await h.ctx.db.administrator.findUniqueOrThrow({ where: { email: email("unverified") } })).toMatchObject({
        subject: null,
        status: "INVITED",
      });
      await refused(subject("invited-suspended"), { email: email("invited-suspended"), email_verified: true });
      expect(await h.ctx.db.administrator.findUniqueOrThrow({ where: { email: email("invited-suspended") } })).toMatchObject({
        subject: null,
        status: "SUSPENDED",
      });
    });
  });

  describe("GET /api/auth/me and POST /api/auth/logout", () => {
    // /api/auth is limited to 30 requests per minute per IP and the tests above used it up:
    // these run against a fresh app instance (the limiter state lives in the app).
    let app: ReturnType<typeof createApiApp>;
    beforeAll(() => {
      app = createApiApp(h.ctx);
    });

    it("requires a session for /me", async () => {
      const res = await supertest(app).get("/api/auth/me");
      expect(res.status).toBe(401);
    });

    it("revokes the session, audits, clears the cookie and returns Hydra's end-session URL", async () => {
      const s = await h.sessionFor("AUDITOR", email("logout"), app);
      const res = await s.post("/api/auth/logout");
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ logoutUrl: (await h.ctx.hydra.discovery()).end_session_endpoint });
      const cleared = sessionCookie(res)!;
      expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
      expect(cleared).toMatch(/; HttpOnly/i);
      const session = await h.ctx.db.adminSession.findFirstOrThrow({
        where: { administratorId: s.admin.id },
        orderBy: { createdAt: "desc" },
      });
      expect(session.revokedAt).not.toBeNull();
      const entry = await h.ctx.db.auditLog.findFirstOrThrow({
        where: { action: "admin.logout", targetId: s.admin.id },
        orderBy: { createdAt: "desc" },
      });
      expect(entry).toMatchObject({ actorId: s.admin.id, targetName: email("logout") });
      // the revoked session no longer works
      expect((await s.get("/api/auth/me")).status).toBe(401);
    });

    it("lets an anonymous browser log out too (only the cookie and Hydra session end)", async () => {
      const res = await supertest(app).post("/api/auth/logout").set("origin", h.env.PORTAL_ORIGIN);
      expect(res.status).toBe(200);
      expect(res.body.logoutUrl).toBe((await h.ctx.hydra.discovery()).end_session_endpoint);
    });

    it("rejects a cross-origin logout", async () => {
      const res = await supertest(app).post("/api/auth/logout").set("origin", "https://evil.example.com");
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("CSRF_FAILED");
    });
  });

  it("limits /api/auth to 30 requests per minute per IP", async () => {
    const fresh = createApiApp(h.ctx);
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await supertest(fresh).get("/api/auth/me")).status);
    expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});
