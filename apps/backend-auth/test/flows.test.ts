// Login, federation, consent and logout flows of the login app with a fake Hydra admin API and a
// fake management API. Characterization tests: written against the code before the layered
// refactor, so the refactor must keep every status, redirect, Hydra call, event and message.
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pino } from "pino";
import { ResponseError } from "@ory/hydra-client-fetch";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { createAuthApp } from "../src/app.js";
import { loadEnv } from "../src/env.js";

const env = loadEnv({
  PUBLIC_URL: "http://login.test",
  HYDRA_ADMIN_URL: "http://hydra:4445",
  INTERNAL_API_URL: "http://api:4001",
  INTERNAL_SERVICE_TOKEN: "x".repeat(32),
  COOKIE_SECRET: Buffer.alloc(32, 7).toString("base64"),
  NODE_ENV: "test",
} as NodeJS.ProcessEnv);

const CH = "challenge-0123456789";
const gone = () => new ResponseError(new Response(null, { status: 410 }));

type Call = [string, unknown];
const calls: Call[] = [];
const events: [string, unknown][] = [];

const app = { id: "app-1", name: "Demo App", status: "ACTIVE", type: "WEB", requirePkce: false, logoUrl: null };
const P = (type: string, slug: string, extra: object = {}) => ({
  id: `id-${slug}`,
  slug,
  name: slug,
  type,
  label: `Sign in ${slug}`,
  isDefault: false,
  hasEmailDomains: false,
  ...extra,
});

const state = {
  loginRequest: null as unknown,
  loginGone: false,
  loginContext: null as unknown,
  identity: null as unknown,
  verifyLocal: null as unknown,
  homeRealm: null as unknown,
  provider: null as unknown,
  consentRequest: null as unknown,
  consentGone: false,
  consentContext: null as unknown,
  logoutRequest: null as unknown,
  txStoreDown: false,
};

const hydra = {
  getOAuth2LoginRequest: async (a: unknown) => {
    calls.push(["getLogin", a]);
    if (state.loginGone) throw gone();
    return state.loginRequest;
  },
  acceptOAuth2LoginRequest: async (a: unknown) => (calls.push(["acceptLogin", a]), { redirect_to: "https://hydra.test/after-login" }),
  rejectOAuth2LoginRequest: async (a: unknown) => (calls.push(["rejectLogin", a]), { redirect_to: "https://hydra.test/login-rejected" }),
  getOAuth2ConsentRequest: async (a: unknown) => {
    calls.push(["getConsent", a]);
    if (state.consentGone) throw gone();
    return state.consentRequest;
  },
  acceptOAuth2ConsentRequest: async (a: unknown) => (calls.push(["acceptConsent", a]), { redirect_to: "https://hydra.test/after-consent" }),
  rejectOAuth2ConsentRequest: async (a: unknown) => (
    calls.push(["rejectConsent", a]),
    { redirect_to: "https://hydra.test/consent-rejected" }
  ),
  getOAuth2LogoutRequest: async (a: unknown) => (calls.push(["getLogout", a]), state.logoutRequest),
  acceptOAuth2LogoutRequest: async (a: unknown) => (calls.push(["acceptLogout", a]), { redirect_to: "https://hydra.test/after-logout" }),
  rejectOAuth2LogoutRequest: async (a: unknown) => (calls.push(["rejectLogout", a]), undefined),
} as never;

const api = {
  loginContext: async (c: string) => (calls.push(["loginContext", c]), state.loginContext),
  identity: async (s: string) => (calls.push(["identity", s]), state.identity),
  event: (type: string, data: unknown) => void events.push([type, data]),
  verifyLocal: async (e: string, p: string) => (calls.push(["verifyLocal", [e, p]]), state.verifyLocal),
  resolveIdentity: async (i: unknown) => (calls.push(["resolveIdentity", i]), { subject: "subject-1" }),
  homeRealm: async (e: string, o?: unknown) => {
    calls.push(["homeRealm", e]);
    if (o !== undefined) calls.push(["homeRealmOptions", o]);
    return typeof state.homeRealm === "function" ? (state.homeRealm as (e: string) => unknown)(e) : state.homeRealm;
  },
  mfaEnroll: async () => ({ secret: "", otpauthUri: "" }),
  mfaConfirm: async () => ({ ok: false, reason: "invalid_code" }),
  mfaVerify: async () => ({ ok: false, reason: "invalid_code" }),
  mfaRecover: async () => ({ ok: false, reason: "invalid_code" }),
  provider: async (s: string) => (calls.push(["provider", s]), state.provider),
  consentContext: async (c: string) => (calls.push(["consentContext", c]), state.consentContext),
  consumeFederationTransaction: async (id: string, expiresAt: Date) => {
    calls.push(["consumeTx", { id, expiresAt }]);
    if (state.txStoreDown) throw new Error("Internal API /v1/federation-transactions/consume failed with HTTP 500");
    const firstUse = !usedTransactions.has(id);
    usedTransactions.add(id);
    return { firstUse };
  },
} as never;
/** Federation transactions marked used (the management API's table). */
const usedTransactions = new Set<string>();

let server: Server;
let base: string;
beforeAll(async () => {
  server = createAuthApp({ env, hydra, api, logger: pino({ level: "silent" }) }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

beforeEach(() => {
  calls.length = 0;
  events.length = 0;
  Object.assign(state, {
    loginRequest: {
      client: { client_id: "client-1" },
      request_url: "https://id.test/oauth2/auth?client_id=client-1&code_challenge=abc&code_challenge_method=S256",
      skip: false,
      subject: "",
      oidc_context: {},
    },
    loginGone: false,
    loginContext: { registered: true, application: app, providers: [P("ENTRA_ID", "corp"), P("LOCAL", "local")] },
    identity: null,
    verifyLocal: { ok: false, reason: "invalid_credentials" },
    homeRealm: { result: "unknown_domain" },
    provider: null,
    consentRequest: null,
    consentGone: false,
    consentContext: null,
    logoutRequest: { client: { client_id: "client-1", client_name: "Demo App" }, subject: "subject-1" },
    txStoreDown: false,
  });
});

const get = (path: string, cookie = "") => fetch(base + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
const post = (path: string, form: Record<string, string>, cookie = "") =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(form),
  });
const setCookies = (res: Response) => res.headers.getSetCookie();
/** GETs a form page and returns its CSRF cookie + token, as a browser would. */
async function csrfFrom(path: string) {
  const res = await get(path);
  const html = await res.text();
  const cookie = setCookies(res)
    .find((c) => c.startsWith("thermis_csrf="))!
    .split(";")[0]!;
  const token = /name="_csrf" value="([^"]+)"/.exec(html)![1]!;
  return { cookie, token, html, res };
}
const named = (n: string) => calls.filter((c) => c[0] === n).map((c) => c[1]);

describe("GET /login", () => {
  it("rejects a missing or malformed challenge", async () => {
    const res = await get("/login?login_challenge=bad");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("The sign-in request is missing or malformed.");
  });

  it("shows 'expired' when Hydra no longer knows the challenge", async () => {
    state.loginGone = true;
    const res = await get(`/login?login_challenge=${CH}`);
    expect(res.status).toBe(410);
    expect(await res.text()).toContain("Sign-in expired");
  });

  it("denies unregistered, disabled and non-PKCE applications through Hydra", async () => {
    state.loginContext = { registered: false };
    let res = await get(`/login?login_challenge=${CH}`);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('href="https://hydra.test/login-rejected"');
    expect(named("rejectLogin")).toEqual([
      { loginChallenge: CH, rejectOAuth2Request: { error: "access_denied", error_description: "application_not_registered" } },
    ]);
    expect(events).toEqual([["LOGIN_REJECTED", { clientId: "client-1", reason: "application_not_registered" }]]);

    state.loginContext = { registered: true, application: { ...app, status: "DISABLED" }, providers: [] };
    res = await get(`/login?login_challenge=${CH}`);
    expect(await res.text()).toContain("This application has been disabled by an administrator.");

    state.loginContext = { registered: true, application: { ...app, requirePkce: true }, providers: [P("LOCAL", "local")] };
    state.loginRequest = { ...(state.loginRequest as object), request_url: "https://id.test/oauth2/auth?client_id=client-1" };
    res = await get(`/login?login_challenge=${CH}`);
    expect(await res.text()).toContain("This application must use PKCE (S256) to sign users in.");
    expect(events.at(-1)).toEqual(["LOGIN_REJECTED", { clientId: "client-1", reason: "pkce_required" }]);
  });

  it("denies an application without sign-in methods, and sends a single external provider straight to it", async () => {
    state.loginContext = { registered: true, application: app, providers: [] };
    expect(await (await get(`/login?login_challenge=${CH}`)).text()).toContain("No sign-in method is configured for this application.");
    state.loginContext = { registered: true, application: app, providers: [P("ENTRA_ID", "corp")] };
    const res = await get(`/login?login_challenge=${CH}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/login/federate?login_challenge=${CH}&provider=corp`);
  });

  it("renders buttons for external providers and the local form", async () => {
    const res = await get(`/login?login_challenge=${CH}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`href="/login/federate?login_challenge=${CH}&amp;provider=corp"`);
    expect(html).toContain("Microsoft Entra ID");
    expect(html).toContain('action="/login/local"');
    expect(html).toContain("Choose how you want to sign in.");
    expect(setCookies(res).some((c) => c.startsWith("thermis_csrf="))).toBe(true);
  });

  it("asks for the e-mail first when a provider owns an e-mail domain", async () => {
    state.loginContext = {
      registered: true,
      application: app,
      providers: [P("ENTRA_ID", "corp", { hasEmailDomains: true }), P("GENERIC_OIDC", "other"), P("LOCAL", "local")],
    };
    const html = await (await get(`/login?login_challenge=${CH}`)).text();
    expect(html).toContain('action="/login/identify"');
    expect(html).toContain("Use your company e-mail address.");
    expect(html).toContain("provider=other");
    expect(html).not.toContain("provider=corp");
  });

  describe("unknown-domain provider", () => {
    const withFallback = (local = true) => ({
      registered: true,
      application: app,
      providers: [
        P("ENTRA_ID", "corp", { hasEmailDomains: true }),
        P("AZURE_AD_B2C", "b2c", { hasEmailDomains: true, unknownDomainFallback: true, passwordResetUrl: "https://b2c.test/reset" }),
        ...(local ? [P("LOCAL", "local")] : []),
      ],
    });

    it("shows the local-account link when the app has an unknown-domain provider and local accounts", async () => {
      state.loginContext = withFallback();
      const html = await (await get(`/login?login_challenge=${CH}`)).text();
      expect(html).toContain('action="/login/identify"');
      expect(html).toContain("Sign in with a local account");
      expect(html).toContain(`href="/login?login_challenge=${CH}&amp;local=1"`);
    });

    it("no local-account link without an unknown-domain provider", async () => {
      state.loginContext = {
        registered: true,
        application: app,
        providers: [P("ENTRA_ID", "corp", { hasEmailDomains: true }), P("LOCAL", "local")],
      };
      const html = await (await get(`/login?login_challenge=${CH}`)).text();
      expect(html).not.toContain("Sign in with a local account");
      state.loginContext = withFallback(false);
      expect(await (await get(`/login?login_challenge=${CH}`)).text()).not.toContain("Sign in with a local account");
    });

    it("local=1 renders the e-mail and password form", async () => {
      state.loginContext = withFallback();
      const res = await get(`/login?login_challenge=${CH}&local=1`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('action="/login/local"');
      expect(html).toContain('name="email"');
      expect(html).toContain('name="password"');
      expect(html).not.toContain('action="/login/identify"');
      expect(html).toContain(`href="/login?login_challenge=${CH}"`);
    });

    it("a wrong password in the local-account form shows that form again", async () => {
      state.loginContext = withFallback();
      const { cookie, token, html } = await csrfFrom(`/login?login_challenge=${CH}&local=1`);
      expect(html).toContain('name="local" value="1"');
      const res = await post(
        "/login/local",
        { _csrf: token, login_challenge: CH, email: "admin@thermis.local", password: "nope", local: "1" },
        cookie,
      );
      expect(res.status).toBe(401);
      const again = await res.text();
      expect(again).toContain("Incorrect e-mail or password.");
      expect(again).toContain('name="password"');
      expect(again).not.toContain('action="/login/identify"');
    });

    it("local=1 without a local provider shows the normal page", async () => {
      state.loginContext = withFallback(false);
      const html = await (await get(`/login?login_challenge=${CH}&local=1`)).text();
      expect(html).toContain('action="/login/identify"');
      expect(html).not.toContain('name="password"');
    });

    it("identify with an unregistered domain redirects to the unknown-domain provider", async () => {
      state.loginContext = withFallback();
      const { cookie, token } = await csrfFrom(`/login?login_challenge=${CH}`);
      const res = await post("/login/identify", { _csrf: token, login_challenge: CH, email: "Budi@VendorX.com", action: "login" }, cookie);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`/login/federate?login_challenge=${CH}&provider=b2c&login_hint=budi%40vendorx.com`);
    });
  });

  it("reuses the SSO session when its provider is allowed", async () => {
    state.loginRequest = { ...(state.loginRequest as object), skip: true, subject: "sub-1" };
    state.identity = { providerId: "id-corp", providerType: "ENTRA_ID", profile: { email: "a@corp" } };
    const res = await get(`/login?login_challenge=${CH}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
    expect(named("acceptLogin")).toEqual([
      {
        loginChallenge: CH,
        acceptOAuth2LoginRequest: {
          subject: "sub-1",
          context: { providerId: "id-corp", providerType: "ENTRA_ID", profile: { email: "a@corp" } },
        },
      },
    ]);
    expect(events).toEqual([["LOGIN_SUCCESS", { clientId: "client-1", subject: "sub-1", reason: "sso_session" }]]);
  });

  describe("e-mail domain of an SSO session", () => {
    const sso = (email: string | undefined, fallback: boolean) => {
      state.loginRequest = { ...(state.loginRequest as object), skip: true, subject: "sub-1" };
      state.identity = { providerId: "id-b2c", providerType: "AZURE_AD_B2C", profile: email ? { email } : {} };
      state.homeRealm = { result: "unknown_domain" };
      state.loginContext = {
        registered: true,
        application: app,
        providers: [
          P("ENTRA_ID", "corp", { hasEmailDomains: true }),
          P("AZURE_AD_B2C", "b2c", { hasEmailDomains: true, unknownDomainFallback: fallback }),
          P("LOCAL", "local"),
        ],
      };
    };

    it("denies an SSO session from an unregistered domain at an app without an unknown-domain provider", async () => {
      sso("budi@vendorx.com", false);
      const res = await get(`/login?login_challenge=${CH}`);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toContain("prompt=login");
      expect(events).toEqual([
        ["LOGIN_REJECTED", { clientId: "client-1", providerId: "id-b2c", reason: "session_domain_not_allowed_reauth" }],
      ]);
      expect(named("acceptLogin")).toEqual([]);

      state.loginRequest = {
        ...(state.loginRequest as object),
        request_url: "https://id.test/oauth2/auth?client_id=client-1&code_challenge=abc&code_challenge_method=S256&prompt=login",
      };
      const denied = await get(`/login?login_challenge=${CH}`);
      expect(denied.status).toBe(403);
      expect(await denied.text()).toContain("Invalid e-mail domain. Use your company e-mail address.");
      expect(events.at(-1)).toEqual(["LOGIN_REJECTED", { clientId: "client-1", reason: "session_domain_not_allowed" }]);
    });

    it("accepts that SSO session at an app whose unknown-domain provider is the session's provider", async () => {
      sso("Budi@VendorX.com ", true);
      const res = await get(`/login?login_challenge=${CH}`);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
      expect(named("homeRealm")).toEqual(["Budi@VendorX.com "]);
      expect(events).toEqual([["LOGIN_SUCCESS", { clientId: "client-1", subject: "sub-1", reason: "sso_session" }]]);
    });

    it("checks the domain without the directory (Graph) lookup", async () => {
      sso("budi@vendorx.com", true);
      await get(`/login?login_challenge=${CH}`);
      expect(named("homeRealmOptions")).toEqual([{ lookup: false }]);
    });

    it("accepts an SSO session whose user name is on a domain of its provider", async () => {
      sso("budi@mail.vendorx.com", false);
      state.identity = {
        providerId: "id-b2c",
        providerType: "AZURE_AD_B2C",
        profile: { email: "budi@mail.vendorx.com", preferred_username: "budi@affco.co.id" },
      };
      state.homeRealm = (e: string) =>
        e.endsWith("@affco.co.id")
          ? {
              result: "ok",
              email: e,
              provider: { id: "id-b2c", slug: "b2c", type: "AZURE_AD_B2C", name: "b2c" },
              lookup: "skipped",
              passwordResetUrl: null,
              groupLabel: null,
            }
          : { result: "unknown_domain" };
      const res = await get(`/login?login_challenge=${CH}`);
      expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
    });

    it("does not look up the domain for a provider without e-mail domains", async () => {
      state.loginRequest = { ...(state.loginRequest as object), skip: true, subject: "sub-1" };
      state.identity = { providerId: "id-corp", providerType: "ENTRA_ID", profile: { email: "a@vendorx.com" } };
      const res = await get(`/login?login_challenge=${CH}`);
      expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
      expect(named("homeRealm")).toEqual([]);
    });

    it("accepts an SSO session without e-mail (the domain cannot be checked)", async () => {
      sso(undefined, false);
      const res = await get(`/login?login_challenge=${CH}`);
      expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
      expect(named("homeRealm")).toEqual([]);
    });
  });

  it("asks Hydra to re-authenticate once when the session's provider is not allowed, then denies", async () => {
    state.loginRequest = { ...(state.loginRequest as object), skip: true, subject: "sub-1" };
    state.identity = { providerId: "id-elsewhere", providerType: "AZURE_AD_B2C", profile: {} };
    const res = await get(`/login?login_challenge=${CH}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("prompt=login");
    expect(events).toEqual([
      ["LOGIN_REJECTED", { clientId: "client-1", providerId: "id-elsewhere", reason: "session_provider_not_allowed_reauth" }],
    ]);

    state.loginRequest = {
      ...(state.loginRequest as object),
      request_url: "https://id.test/oauth2/auth?client_id=client-1&code_challenge=abc&code_challenge_method=S256&prompt=login",
    };
    const denied = await get(`/login?login_challenge=${CH}`);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain(
      "Your current session was established with a sign-in method that this application does not accept.",
    );
  });

  describe("local account SSO session and MFA enrolment", () => {
    const forcedUrl = "https://id.test/oauth2/auth?client_id=client-1&code_challenge=abc&code_challenge_method=S256&prompt=login";
    const localSession = (mfaEnrolled: boolean) => {
      state.loginRequest = { ...(state.loginRequest as object), skip: true, subject: "sub-1" };
      state.identity = { providerId: "id-local", providerType: "LOCAL", profile: {}, mfaRequired: true, mfaEnrolled };
    };

    it("asks Hydra to re-authenticate once when MFA is required but not enrolled, then denies", async () => {
      localSession(false);
      const res = await get(`/login?login_challenge=${CH}`);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toContain("prompt=login");
      expect(events).toEqual([
        ["LOGIN_REJECTED", { clientId: "client-1", providerId: "id-local", reason: "mfa_enrollment_required_reauth" }],
      ]);

      state.loginRequest = { ...(state.loginRequest as object), request_url: forcedUrl };
      const denied = await get(`/login?login_challenge=${CH}`);
      expect(denied.status).toBe(403);
      expect(await denied.text()).toContain("Two-step verification must be set up. Sign in again with your password.");
      expect(events.at(-1)).toEqual(["LOGIN_REJECTED", { clientId: "client-1", reason: "mfa_enrollment_required" }]);
    });

    it("accepts the SSO session once MFA is enrolled", async () => {
      localSession(true);
      const res = await get(`/login?login_challenge=${CH}`);
      expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
    });
  });
});

describe("POST /login/local", () => {
  it("refuses a form without a valid CSRF token", async () => {
    const res = await post("/login/local", { login_challenge: CH, email: "a@b.c", password: "x" });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Request rejected");
    expect(named("verifyLocal")).toEqual([]);
  });

  it("shows the error and keeps the e-mail on a wrong or locked password", async () => {
    const { cookie, token } = await csrfFrom(`/login?login_challenge=${CH}`);
    let res = await post("/login/local", { _csrf: token, login_challenge: CH, email: " a@b.c ", password: "wrong" }, cookie);
    expect(res.status).toBe(401);
    let html = await res.text();
    expect(html).toContain("Incorrect e-mail or password.");
    expect(html).toContain('value="a@b.c"');
    expect(named("verifyLocal")).toEqual([["a@b.c", "wrong"]]);
    expect(events.at(-1)).toEqual(["LOGIN_FAILURE", { clientId: "client-1", providerId: "id-local", reason: "invalid_credentials" }]);

    state.verifyLocal = { ok: false, reason: "locked" };
    res = await post("/login/local", { _csrf: token, login_challenge: CH, email: "a@b.c", password: "x" }, cookie);
    html = await res.text();
    expect(html).toContain("This account is temporarily locked after repeated failed attempts. Try again later.");
  });

  it("accepts the login with the local profile, amr pwd and the remember choice", async () => {
    state.verifyLocal = { ok: true, account: { id: "acc-1", email: "a@b.c", displayName: "Ana" }, providerId: "id-local" };
    const { cookie, token } = await csrfFrom(`/login?login_challenge=${CH}`);
    const res = await post("/login/local", { _csrf: token, login_challenge: CH, email: "a@b.c", password: "right", remember: "1" }, cookie);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
    expect(named("resolveIdentity")).toEqual([{ providerId: "id-local", upstreamSubject: "acc-1", email: "a@b.c", displayName: "Ana" }]);
    expect(named("acceptLogin")).toEqual([
      {
        loginChallenge: CH,
        acceptOAuth2LoginRequest: {
          subject: "subject-1",
          remember: true,
          remember_for: env.REMEMBER_LOGIN_SECONDS,
          amr: ["pwd"],
          context: {
            providerId: "id-local",
            providerType: "LOCAL",
            profile: { email: "a@b.c", email_verified: true, name: "Ana", preferred_username: "a@b.c" },
          },
        },
      },
    ]);
    expect(events.at(-1)).toEqual(["LOGIN_SUCCESS", { clientId: "client-1", providerId: "id-local", subject: "subject-1" }]);
  });

  it("denies when the application does not accept local accounts", async () => {
    const { cookie, token } = await csrfFrom(`/login?login_challenge=${CH}`);
    state.loginContext = { registered: true, application: app, providers: [P("ENTRA_ID", "corp"), P("GENERIC_OIDC", "g")] };
    const res = await post("/login/local", { _csrf: token, login_challenge: CH, email: "a@b.c", password: "x" }, cookie);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Local accounts are not allowed for this application.");
  });
});

describe("POST /login/identify (e-mail first)", () => {
  const hrd = () => ({
    registered: true,
    application: app,
    providers: [P("ENTRA_ID", "corp", { hasEmailDomains: true }), P("LOCAL", "local")],
  });

  it("federates to the provider of the domain with the typed address as login hint", async () => {
    state.loginContext = hrd();
    state.homeRealm = {
      result: "ok",
      email: "ana@corp.test",
      provider: { id: "id-corp", slug: "corp", type: "ENTRA_ID", name: "corp" },
      lookup: "skipped",
      passwordResetUrl: null,
      groupLabel: null,
    };
    const { cookie, token } = await csrfFrom(`/login?login_challenge=${CH}`);
    const res = await post("/login/identify", { _csrf: token, login_challenge: CH, email: "Ana@Corp.test", action: "login" }, cookie);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/login/federate?login_challenge=${CH}&provider=corp&login_hint=ana%40corp.test`);
    expect(named("homeRealm")).toEqual(["Ana@Corp.test"]);
  });

  it("sends an unknown domain to the local password step, or shows an error without local accounts", async () => {
    state.loginContext = hrd();
    const { cookie, token } = await csrfFrom(`/login?login_challenge=${CH}`);
    const local = await post("/login/identify", { _csrf: token, login_challenge: CH, email: " X@Unknown.test", action: "login" }, cookie);
    expect(local.status).toBe(200);
    const html = await local.text();
    expect(html).toContain('name="step" value="password"');
    expect(html).toContain("Enter the password for <strong>x@unknown.test</strong>.");

    state.loginContext = { registered: true, application: app, providers: [P("ENTRA_ID", "corp", { hasEmailDomains: true })] };
    const res = await post("/login/identify", { _csrf: token, login_challenge: CH, email: "x@unknown.test", action: "login" }, cookie);
    expect(res.status).toBe(401);
    expect(events.at(-1)).toEqual(["LOGIN_FAILURE", { clientId: "client-1", reason: "unknown_email_domain" }]);
  });

  it("starts a password reset and resumes the sign-in afterwards", async () => {
    state.loginContext = hrd();
    state.homeRealm = {
      result: "ok",
      email: "ana@corp.test",
      provider: { id: "id-corp", slug: "corp", type: "ENTRA_ID", name: "corp" },
      lookup: "skipped",
      passwordResetUrl: "https://reset.test/sspr",
      groupLabel: null,
    };
    const { cookie, token } = await csrfFrom(`/login?login_challenge=${CH}`);
    const res = await post("/login/identify", { _csrf: token, login_challenge: CH, email: "ana@corp.test", action: "forgot" }, cookie);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/^https:\/\/reset\.test\/sspr/);
    const reset = setCookies(res).find((c) => c.startsWith("thermis_pwreset="))!;
    expect(reset).toContain(`thermis_pwreset=${CH}`);
    expect(reset).toContain("Max-Age=1800"); // PASSWORD_RESET_SECONDS default
    expect(events.at(-1)).toEqual(["LOGIN_FAILURE", { clientId: "client-1", providerId: "id-corp", reason: "password_reset_started" }]);

    const back = await get("/login/password-reset/return", reset.split(";")[0]!);
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(`/login?login_challenge=${CH}`);
    const none = await get("/login/password-reset/return");
    expect(none.status).toBe(200);
    expect(await none.text()).toContain("Password reset finished");
  });
});

describe("federation", () => {
  const runtime = (extra: object = {}) => ({
    id: "id-corp",
    slug: "corp",
    name: "Corp IdP",
    type: "GENERIC_OIDC",
    trustEmail: false,
    passwordResetUrl: null,
    claimMappings: [],
    oidc: {
      issuer: "http://127.0.0.1:9",
      clientId: "thermis",
      clientSecret: "s",
      tokenEndpointAuthMethod: "client_secret_post",
      authorizationEndpoint: "http://127.0.0.1:9/authorize",
      tokenEndpoint: "http://127.0.0.1:9/token",
      userinfoEndpoint: null,
      jwksUri: "http://127.0.0.1:9/jwks",
      endSessionEndpoint: null,
      scopes: ["openid", "email"],
      usePkce: true,
    },
    entra: null,
    allowInsecure: true,
    ...extra,
  });

  describe("e-mail domain of a federation callback", () => {
    let upstream: http.Server;
    let issuer = "";
    let sign: (claims: Record<string, unknown>) => Promise<string>;
    let idToken = "";
    beforeAll(async () => {
      const { publicKey, privateKey } = await generateKeyPair("RS256");
      const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
      upstream = http.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/jwks") return void res.end(JSON.stringify({ keys: [jwk] }));
        req.resume();
        res.end(JSON.stringify({ id_token: idToken, access_token: "at", token_type: "Bearer", expires_in: 300 }));
      });
      await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
      issuer = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      sign = (claims) =>
        new SignJWT(claims)
          .setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setIssuer(issuer)
          .setAudience("thermis")
          .setSubject("vendor-1")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
    });
    afterAll(() => void upstream.close());

    const signIn = async (fallback: boolean, opts: { type?: string; hint?: string; claims?: Record<string, unknown> } = {}) => {
      const type = opts.type ?? "GENERIC_OIDC";
      state.provider = runtime({
        type,
        oidc: {
          ...runtime().oidc,
          issuer,
          authorizationEndpoint: `${issuer}/authorize`,
          tokenEndpoint: `${issuer}/token`,
          jwksUri: `${issuer}/jwks`,
        },
      });
      state.loginContext = {
        registered: true,
        application: app,
        providers: [P(type, "corp", { hasEmailDomains: true, unknownDomainFallback: fallback }), P("LOCAL", "local")],
      };
      if (typeof state.homeRealm !== "function") state.homeRealm = { result: "unknown_domain" };
      const start = await get(
        `/login/federate?login_challenge=${CH}&provider=corp${opts.hint ? `&login_hint=${encodeURIComponent(opts.hint)}` : ""}`,
      );
      const q = new URL(start.headers.get("location")!).searchParams;
      idToken = await sign({ nonce: q.get("nonce"), ...(opts.claims ?? { email: "budi@vendorx.com" }) });
      const cookie = setCookies(start)
        .find((c) => c.startsWith("thermis_fed_"))!
        .split(";")[0]!;
      return get(`/federation/callback/corp?state=${q.get("state")}&code=abc`, cookie);
    };

    it("refuses a federation callback whose e-mail domain is not allowed", async () => {
      const res = await signIn(false);
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("Invalid e-mail domain. Use your company e-mail address.");
      expect(named("homeRealm")).toEqual(["budi@vendorx.com"]);
      expect(events.at(-1)).toEqual(["LOGIN_REJECTED", { clientId: "client-1", reason: "email_domain_not_allowed" }]);
      expect(named("acceptLogin")).toEqual([]);
      expect(named("resolveIdentity")).toEqual([]);
      expect(named("homeRealmOptions")).toEqual([{ lookup: false }]);
    });

    it("retries an account mismatch before judging the e-mail domain", async () => {
      const res = await signIn(false, { hint: "budi@affco.co.id", claims: { email: "other@vendorx.com" } });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`/login/federate?login_challenge=${CH}&provider=corp&login_hint=budi%40affco.co.id&force=1`);
      expect(named("homeRealm")).toEqual([]);
    });

    it("judges the callback by the typed address when the account answers to it", async () => {
      state.homeRealm = (e: string) =>
        e.endsWith("@affco.co.id")
          ? {
              result: "ok",
              email: e,
              provider: { id: "id-corp", slug: "corp", type: "ENTRA_ID", name: "corp" },
              lookup: "skipped",
              passwordResetUrl: null,
              groupLabel: null,
            }
          : { result: "unknown_domain" };
      const res = await signIn(false, {
        type: "ENTRA_ID",
        hint: "budi@affco.co.id",
        claims: { email: "budi@mail.vendorx.com", upn: "budi@affco.co.id" },
      });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
    });

    it("accepts the callback at the application's unknown-domain provider", async () => {
      const res = await signIn(true);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
      expect(named("acceptLogin")).toHaveLength(1);
    });
  });

  it("rejects bad input and providers the application does not accept", async () => {
    expect((await get(`/login/federate?login_challenge=${CH}&provider=Bad!`)).status).toBe(400);
    const res = await get(`/login/federate?login_challenge=${CH}&provider=nope`);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("This sign-in method is not allowed for this application.");
  });

  it("redirects to the upstream authorization endpoint and keeps the transaction in a cookie", async () => {
    state.provider = runtime();
    state.loginRequest = {
      ...(state.loginRequest as object),
      request_url: "https://id.test/oauth2/auth?client_id=client-1&code_challenge=abc&code_challenge_method=S256&prompt=login&max_age=60",
    };
    const res = await get(`/login/federate?login_challenge=${CH}&provider=corp&login_hint=Ana@Corp.test`);
    expect(res.status).toBe(303);
    const url = new URL(res.headers.get("location")!);
    expect(url.origin + url.pathname).toBe("http://127.0.0.1:9/authorize");
    const q = Object.fromEntries(url.searchParams);
    expect(q).toMatchObject({
      client_id: "thermis",
      redirect_uri: "http://login.test/federation/callback/corp",
      scope: "openid email",
      response_type: "code",
      code_challenge_method: "S256",
      prompt: "login",
      max_age: "60",
      login_hint: "ana@corp.test",
    });
    expect(q.state).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const tx = setCookies(res).find((c) => c.startsWith(`thermis_fed_${q.state!.slice(0, 12)}=`));
    expect(tx).toBeDefined();
    expect(tx).toMatch(/HttpOnly/i);
    expect(tx).toContain("Max-Age=600"); // FEDERATION_TRANSACTION_SECONDS default
  });

  it("handles callbacks: unknown state, upstream errors, B2C forgot-password and failed verification", async () => {
    const unknown = await get("/federation/callback/corp?state=nothing-like-this-state&code=x");
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("We could not match this response to a sign-in in progress.");

    const start = async (provider: object) => {
      state.provider = provider;
      const res = await get(`/login/federate?login_challenge=${CH}&provider=corp`);
      const st = new URL(res.headers.get("location")!).searchParams.get("state")!;
      return {
        st,
        cookie: setCookies(res)
          .find((c) => c.startsWith("thermis_fed_"))!
          .split(";")[0]!,
      };
    };

    let tx = await start(runtime());
    const denied = await get(`/federation/callback/corp?state=${tx.st}&error=access_denied`, tx.cookie);
    expect(denied.status).toBe(401);
    expect(await denied.text()).toContain("Sign-in was cancelled or denied by the identity provider.");
    expect(events.at(-1)).toEqual(["LOGIN_FAILURE", { providerId: "id-corp", reason: "upstream:access_denied" }]);
    // The transaction is marked used under the SHA-256 of its state (never the state itself), until
    // the cookie expires (10 minutes).
    const [, used] = calls.find(([n]) => n === "consumeTx") as [string, { id: string; expiresAt: Date }];
    expect(used.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(used.id).not.toBe(tx.st);
    expect(used.expiresAt.getTime() - Date.now()).toBeGreaterThan(590_000);
    expect(used.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(600_000);
    // A replayed copy of the (stateless) cookie is refused, on any replica.
    const replay = await get(`/federation/callback/corp?state=${tx.st}&error=access_denied`, tx.cookie);
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain("We could not match this response to a sign-in in progress.");
    expect(events.at(-1)).toEqual(["LOGIN_REJECTED", { reason: "transaction_replayed" }]);

    tx = await start(runtime({ type: "AZURE_AD_B2C", passwordResetUrl: "https://b2c.test/reset" }));
    const forgot = await get(
      `/federation/callback/corp?state=${tx.st}&error=access_denied&error_description=AADB2C90118%3A+forgot`,
      tx.cookie,
    );
    expect(forgot.status).toBe(303);
    expect(forgot.headers.get("location")).toBe("https://b2c.test/reset");

    // Fails closed when the management API cannot record the use.
    tx = await start(runtime());
    state.txStoreDown = true;
    const down = await get(`/federation/callback/corp?state=${tx.st}&code=abc`, tx.cookie);
    expect(down.status).toBe(503);
    expect(await down.text()).toContain("Sign-in is temporarily unavailable.");
    state.txStoreDown = false;

    tx = await start(runtime());
    const broken = await get(`/federation/callback/corp?state=${tx.st}&code=abc`, tx.cookie);
    expect(broken.status).toBe(401);
    expect(await broken.text()).toContain("The response from Corp IdP could not be verified.");
    expect(events.at(-1)).toEqual(["LOGIN_FAILURE", { providerId: "id-corp", reason: "token_validation_failed" }]);
  });
});

describe("consent", () => {
  const consentCtx = () => ({
    registered: true,
    application: { id: "app-1", name: "Demo App", status: "ACTIVE", logoUrl: null },
    scopes: [
      {
        name: "openid",
        displayName: "Sign you in",
        description: null,
        kind: "IDENTITY",
        claims: [],
        showInConsent: false,
        apiResource: null,
      },
      {
        name: "email",
        displayName: "Your e-mail",
        description: "Read it",
        kind: "IDENTITY",
        claims: ["email", "email_verified"],
        showInConsent: true,
        apiResource: null,
      },
      {
        name: "orders.read",
        displayName: "Read orders",
        description: "Orders",
        kind: "RESOURCE",
        claims: [],
        showInConsent: true,
        apiResource: "Orders API",
      },
    ],
    claims: [
      { claimName: "tenant", source: "STATIC", value: "acme", target: "BOTH" },
      { claimName: "dept", source: "USER_CLAIM", value: "department", target: "ACCESS_TOKEN" },
    ],
  });
  const request = (extra: object = {}) => ({
    client: { client_id: "client-1" },
    subject: "sub-1",
    requested_scope: ["openid", "email", "orders.read", "mystery"],
    requested_access_token_audience: ["https://orders.test"],
    context: { providerId: "id-corp", providerType: "ENTRA_ID", profile: { email: "a@corp", email_verified: true, department: "IT" } },
    skip: false,
    ...extra,
  });
  const session = {
    id_token: { email: "a@corp", email_verified: true, tenant: "acme" },
    access_token: { tenant: "acme", dept: "IT", idp: "ENTRA_ID" },
  };

  it("rejects a bad challenge and an expired one", async () => {
    expect((await get("/consent?consent_challenge=x")).status).toBe(400);
    state.consentGone = true;
    expect((await get(`/consent?consent_challenge=${CH}`)).status).toBe(410);
  });

  it("rejects consent for a disabled application", async () => {
    state.consentRequest = request();
    state.consentContext = { ...consentCtx(), application: { ...consentCtx().application, status: "DISABLED" } };
    const res = await get(`/consent?consent_challenge=${CH}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://hydra.test/consent-rejected");
    expect(named("rejectConsent")).toEqual([
      { consentChallenge: CH, rejectOAuth2Request: { error: "access_denied", error_description: "application_disabled" } },
    ]);
  });

  it("accepts a remembered consent at once, with the claims of the granted identity scopes", async () => {
    state.consentRequest = request({ skip: true });
    state.consentContext = consentCtx();
    const res = await get(`/consent?consent_challenge=${CH}`);
    expect(res.status).toBe(303);
    expect(named("acceptConsent")).toEqual([
      {
        consentChallenge: CH,
        acceptOAuth2ConsentRequest: {
          grant_scope: ["openid", "email", "orders.read", "mystery"],
          grant_access_token_audience: ["https://orders.test"],
          remember: false,
          session,
        },
      },
    ]);
    expect(events).toEqual([["CONSENT_GRANTED", { clientId: "client-1", subject: "sub-1", reason: "remembered" }]]);
  });

  it("shows the consent page and applies the user's decision", async () => {
    state.consentRequest = request();
    state.consentContext = consentCtx();
    const { cookie, token, html, res } = await csrfFrom(`/consent?consent_challenge=${CH}`);
    expect(res.status).toBe(200);
    expect(html).toContain("<strong>Demo App</strong> is requesting permission to:");
    expect(html).toContain("Your e-mail");
    expect(html).toContain("Read orders");
    expect(html).toContain("Orders API");
    expect(html).toContain("<code>mystery</code>");
    expect(html).not.toContain("Sign you in");
    expect(html).toContain("Signed in as a@corp");

    const allow = await post("/consent", { _csrf: token, consent_challenge: CH, decision: "allow", remember: "1" }, cookie);
    expect(allow.status).toBe(303);
    expect(named("acceptConsent")).toEqual([
      {
        consentChallenge: CH,
        acceptOAuth2ConsentRequest: {
          grant_scope: ["openid", "email", "orders.read", "mystery"],
          grant_access_token_audience: ["https://orders.test"],
          remember: true,
          remember_for: env.REMEMBER_CONSENT_SECONDS,
          session,
        },
      },
    ]);
    expect(events.at(-1)).toEqual(["CONSENT_GRANTED", { clientId: "client-1", subject: "sub-1" }]);

    const deny = await post("/consent", { _csrf: token, consent_challenge: CH, decision: "deny" }, cookie);
    expect(deny.headers.get("location")).toBe("https://hydra.test/consent-rejected");
    expect(events.at(-1)).toEqual(["CONSENT_DENIED", { clientId: "client-1", subject: "sub-1" }]);

    expect((await post("/consent", { consent_challenge: CH, decision: "allow" })).status).toBe(403);
  });
});

describe("logout and info pages", () => {
  it("signs out at once when the client skips logout consent", async () => {
    state.logoutRequest = { client: { client_id: "client-1", skip_logout_consent: true }, subject: "sub-1" };
    const res = await get(`/logout?logout_challenge=${CH}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://hydra.test/after-logout");
    expect(events).toEqual([["LOGOUT", { clientId: "client-1", subject: "sub-1" }]]);
  });

  it("asks first, then signs out or stays signed in", async () => {
    const { cookie, token, html } = await csrfFrom(`/logout?logout_challenge=${CH}`);
    expect(html).toContain("Sign out?");
    const stay = await post("/logout", { _csrf: token, logout_challenge: CH, decision: "cancel" }, cookie);
    expect(stay.status).toBe(200);
    expect(await stay.text()).toContain("You are still signed in");
    expect(named("rejectLogout")).toEqual([{ logoutChallenge: CH }]);
    const out = await post("/logout", { _csrf: token, logout_challenge: CH, decision: "logout" }, cookie);
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("https://hydra.test/after-logout");
    expect(events.at(-1)).toEqual(["LOGOUT", { clientId: "client-1", subject: "subject-1" }]);
    expect((await get("/logout?logout_challenge=bad")).status).toBe(400);
  });

  it("renders the signed-out and the (escaped) error pages", async () => {
    expect(await (await get("/logged-out")).text()).toContain("You have been signed out");
    const err = await get("/error?error=%3Cscript%3E&error_description=bad%20%3Cb%3Ething%3C%2Fb%3E");
    expect(err.status).toBe(400);
    const html = await err.text();
    expect(html).toContain("bad &lt;b&gt;thing&lt;/b&gt;");
    expect(html).toContain("<code>&lt;script&gt;</code>");
  });
});
