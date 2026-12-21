// MFA step of local accounts: enrolment, code, recovery code, with a fake Hydra admin API and a fake
// management API (harness copied from flows.test.ts).
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pino } from "pino";
import { ResponseError } from "@ory/hydra-client-fetch";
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
  mfaEnroll: { secret: "ABCDEFGHIJKLMNOP", otpauthUri: "otpauth://totp/Thermis:a%40b.c?secret=ABCDEFGHIJKLMNOP&issuer=Thermis" } as unknown,
  mfaConfirm: null as unknown,
  mfaVerify: null as unknown,
  mfaRecover: null as unknown,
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
  mfaEnroll: async (a: string) => (calls.push(["mfaEnroll", a]), state.mfaEnroll),
  mfaConfirm: async (a: string, c: string) => (calls.push(["mfaConfirm", [a, c]]), state.mfaConfirm),
  mfaVerify: async (a: string, c: string) => (calls.push(["mfaVerify", [a, c]]), state.mfaVerify),
  mfaRecover: async (a: string, c: string) => (calls.push(["mfaRecover", [a, c]]), state.mfaRecover),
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
    mfaEnroll: { secret: "ABCDEFGHIJKLMNOP", otpauthUri: "otpauth://totp/Thermis:a%40b.c?secret=ABCDEFGHIJKLMNOP&issuer=Thermis" },
    mfaConfirm: { ok: true, recoveryCodes: Array.from({ length: 10 }, (_, i) => `RCODE-${i}-XXXX`) },
    mfaVerify: { ok: true },
    mfaRecover: { ok: true, remaining: 7 },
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

const ACCOUNT = { id: "acc-1", email: "a@b.c", displayName: "Ana" };
const WRONG = "That code is not valid. Try again.";
const LOCKED = "This account is temporarily locked after repeated failed attempts. Try again later.";
const TOO_LONG = "Your sign-in took too long. Enter your password again.";
const ALREADY_ENABLED =
  "Two-step verification is already set up. If you did not save the recovery codes, ask an administrator to reset two-step verification.";
const NO_ACTIVE_CONTENT = /<script|\sstyle=|\son[a-z]+=/i;
const cookieOf = (res: Response, name: string) => setCookies(res).find((c) => c.startsWith(`${name}=`));
const pair = (c: string | undefined) => c!.split(";")[0]!;

/** Enters the password of a local account and returns the cookies a browser would hold afterwards. */
async function passwordStep(mfa: "enroll" | "verify" | "none", remember = "1") {
  state.verifyLocal = { ok: true, account: ACCOUNT, providerId: "id-local", mfa };
  const { cookie, token } = await csrfFrom(`/login?login_challenge=${CH}`);
  const res = await post("/login/local", { _csrf: token, login_challenge: CH, email: ACCOUNT.email, password: "right", remember }, cookie);
  const mfaCookie = cookieOf(res, "thermis_mfa");
  return { res, token, cookies: [cookie, mfaCookie ? pair(mfaCookie) : ""].filter(Boolean).join("; ") };
}
const mfaPage = (cookies: string) => get(`/login/mfa?login_challenge=${CH}`, cookies);
const form = (token: string, code: string) => ({ _csrf: token, login_challenge: CH, code });

describe("POST /login/local with a second step", () => {
  it("redirects to the MFA page, sets the cookie and does not accept the login", async () => {
    const { res } = await passwordStep("verify");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/login/mfa?login_challenge=${CH}`);
    expect(cookieOf(res, "thermis_mfa")).toContain("HttpOnly");
    expect(named("acceptLogin")).toEqual([]);
    expect(named("resolveIdentity")).toEqual([]);
  });

  it("keeps the old behaviour when mfa is none", async () => {
    const { res } = await passwordStep("none");
    expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
    expect(cookieOf(res, "thermis_mfa")).toBeUndefined();
    expect((named("acceptLogin")[0] as { acceptOAuth2LoginRequest: { amr: string[] } }).acceptOAuth2LoginRequest.amr).toEqual(["pwd"]);
  });
});

describe("GET /login/mfa", () => {
  it("shows the QR code and the grouped secret at the enrol stage, the same secret every time", async () => {
    const { cookies } = await passwordStep("enroll");
    const first = await mfaPage(cookies);
    const text = await first.text();
    expect(first.status).toBe(200);
    expect(named("mfaEnroll")).toEqual(["acc-1"]);
    expect(text).toContain("Set up two-step verification");
    expect(text).toContain('alt="QR code"');
    expect(text).toContain('src="data:image/svg+xml;base64,');
    expect(text).toContain("ABCD EFGH IJKL MNOP");
    expect(await (await mfaPage(cookies)).text()).toContain("ABCD EFGH IJKL MNOP");
    expect(text).toContain("Activate");
    expect(text).toMatch(/inputmode="numeric"/);
    expect(text).toMatch(/autocomplete="one-time-code"/);
    // Room for "123 456": spaces are allowed by the pattern and removed before the check.
    expect(text).toContain('maxlength="7"');
    expect(text).not.toMatch(NO_ACTIVE_CONTENT);
  });

  it("moves on to the code step when TOTP was enabled meanwhile (409 from enrol), without a failure", async () => {
    const { cookies, token } = await passwordStep("enroll");
    state.mfaEnroll = null;
    const res = await mfaPage(cookies);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(ALREADY_ENABLED);
    expect(text).toContain("Two-step verification");
    expect(text).toContain("Use a recovery code");
    expect(text).not.toMatch(NO_ACTIVE_CONTENT);
    expect(events.filter((e) => e[0] === "LOGIN_FAILURE")).toEqual([]);
    // The pending sign-in is now at the verify stage: a code signs in.
    const next = [cookies.split("; ")[0], pair(cookieOf(res, "thermis_mfa"))].join("; ");
    const done = await post("/login/mfa/verify", form(token, "123456"), next);
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe("https://hydra.test/after-login");
  });

  it("shows the code form and the recovery link at the verify stage", async () => {
    const { cookies } = await passwordStep("verify");
    const text = await (await mfaPage(cookies)).text();
    expect(text).toContain("Two-step verification");
    expect(text).toContain("Continue");
    expect(text).toContain("Use a recovery code");
    expect(named("mfaEnroll")).toEqual([]);
    expect(text).not.toMatch(NO_ACTIVE_CONTENT);
  });
});

describe("POST /login/mfa/enroll", () => {
  it("rejects a wrong code with the form and 401", async () => {
    const { cookies, token } = await passwordStep("enroll");
    state.mfaConfirm = { ok: false, reason: "invalid_code" };
    const res = await post("/login/mfa/enroll", form(token, "000000"), cookies);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).toContain(WRONG);
    expect(text).toContain("Set up two-step verification");
    expect(named("acceptLogin")).toEqual([]);
    expect(events.at(-1)).toEqual(["LOGIN_FAILURE", { clientId: "client-1", providerId: "id-local", reason: "mfa_invalid_code" }]);
  });

  it("shows ten recovery codes once, then continue accepts the login with pwd and otp", async () => {
    const { cookies, token } = await passwordStep("enroll", "1");
    const res = await post("/login/mfa/enroll", form(token, "123 456"), cookies);
    expect(res.status).toBe(200);
    expect(named("mfaConfirm")).toEqual([["acc-1", "123456"]]);
    const text = await res.text();
    expect(text).toContain("Save your recovery codes");
    expect(text).toContain("I have saved these codes");
    for (let i = 0; i < 10; i++) expect(text).toContain(`RCODE-${i}-XXXX`);
    expect(text).not.toMatch(NO_ACTIVE_CONTENT);
    expect(named("acceptLogin")).toEqual([]);

    const next = [cookies.split("; ")[0], pair(cookieOf(res, "thermis_mfa"))].join("; ");
    const done = await post("/login/mfa/continue", { _csrf: token, login_challenge: CH }, next);
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe("https://hydra.test/after-login");
    expect(named("acceptLogin")).toEqual([
      {
        loginChallenge: CH,
        acceptOAuth2LoginRequest: {
          subject: "subject-1",
          remember: true,
          remember_for: env.REMEMBER_LOGIN_SECONDS,
          amr: ["pwd", "otp"],
          context: {
            providerId: "id-local",
            providerType: "LOCAL",
            profile: { email: "a@b.c", email_verified: true, name: "Ana", preferred_username: "a@b.c" },
          },
        },
      },
    ]);
    expect(cookieOf(done, "thermis_mfa")).toMatch(/thermis_mfa=;/);
  });

  it("treats already_enabled (a double submit) as the code step, not as a failure or a 500", async () => {
    const { cookies, token } = await passwordStep("enroll");
    state.mfaConfirm = { ok: false, reason: "already_enabled" };
    state.mfaEnroll = null; // the API would answer 409 to a new enrolment
    const res = await post("/login/mfa/enroll", form(token, "123456"), cookies);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(ALREADY_ENABLED);
    expect(text).toContain('action="/login/mfa/verify"');
    expect(text).not.toMatch(NO_ACTIVE_CONTENT);
    expect(named("mfaEnroll")).toEqual([]);
    expect(events.filter((e) => e[0] === "LOGIN_FAILURE")).toEqual([]);
    expect(named("acceptLogin")).toEqual([]);
    const next = [cookies.split("; ")[0], pair(cookieOf(res, "thermis_mfa"))].join("; ");
    const verify = await mfaPage(next);
    expect(await verify.text()).toContain("Use a recovery code");
  });

  it("does not let continue through before the codes were shown", async () => {
    const { cookies, token } = await passwordStep("enroll");
    const res = await post("/login/mfa/continue", { _csrf: token, login_challenge: CH }, cookies);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/login/mfa?login_challenge=${CH}`);
    expect(named("acceptLogin")).toEqual([]);
  });
});

describe("POST /login/mfa/verify", () => {
  it("accepts the login with amr pwd and otp, without remember when not asked", async () => {
    const { cookies, token } = await passwordStep("verify", "0");
    const res = await post("/login/mfa/verify", form(token, "123456"), cookies);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
    expect(named("mfaVerify")).toEqual([["acc-1", "123456"]]);
    const accepted = named("acceptLogin")[0] as { acceptOAuth2LoginRequest: { amr: string[]; remember: boolean } };
    expect(accepted.acceptOAuth2LoginRequest.amr).toEqual(["pwd", "otp"]);
    expect(accepted.acceptOAuth2LoginRequest.remember).toBe(false);
  });

  it("never sends the API more than 32 characters", async () => {
    const { cookies, token } = await passwordStep("verify");
    await post("/login/mfa/verify", form(token, "1".repeat(40)), cookies);
    expect(named("mfaVerify")).toEqual([["acc-1", "1".repeat(32)]]);
  });

  it("answers a wrong code with 401 and the error", async () => {
    const { cookies, token } = await passwordStep("verify");
    state.mfaVerify = { ok: false, reason: "invalid_code" };
    const res = await post("/login/mfa/verify", form(token, "000000"), cookies);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain(WRONG);
    expect(named("acceptLogin")).toEqual([]);
  });

  it("shows the locked message", async () => {
    const { cookies, token } = await passwordStep("verify");
    state.mfaVerify = { ok: false, reason: "locked" };
    const res = await post("/login/mfa/verify", form(token, "000000"), cookies);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain(LOCKED);
    expect(events.at(-1)).toEqual(["LOGIN_FAILURE", { clientId: "client-1", providerId: "id-local", reason: "mfa_locked" }]);
  });
});

describe("/login/mfa/recovery", () => {
  it("shows the recovery form", async () => {
    const { cookies } = await passwordStep("verify");
    const res = await get(`/login/mfa/recovery?login_challenge=${CH}`, cookies);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("recovery code");
    expect(text).not.toMatch(NO_ACTIVE_CONTENT);
  });

  it("accepts the login straight away when enough codes remain", async () => {
    const { cookies, token } = await passwordStep("verify");
    const res = await post("/login/mfa/recovery", form(token, "ABCD-EFGH"), cookies);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://hydra.test/after-login");
    expect(named("mfaRecover")).toEqual([["acc-1", "ABCD-EFGH"]]);
    expect((named("acceptLogin")[0] as { acceptOAuth2LoginRequest: { amr: string[] } }).acceptOAuth2LoginRequest.amr).toEqual([
      "pwd",
      "otp",
    ]);
  });

  it("warns when few codes remain, then continue accepts the login", async () => {
    const { cookies, token } = await passwordStep("verify");
    state.mfaRecover = { ok: true, remaining: 2 };
    const res = await post("/login/mfa/recovery", form(token, "ABCD-EFGH"), cookies);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(
      "You have 2 recovery codes left. Ask an administrator to reset two-step verification to get new ones.",
    );
    expect(named("acceptLogin")).toEqual([]);
    const next = [cookies.split("; ")[0], pair(cookieOf(res, "thermis_mfa"))].join("; ");
    const done = await post("/login/mfa/continue", { _csrf: token, login_challenge: CH }, next);
    expect(done.status).toBe(303);
    expect(named("acceptLogin")).toHaveLength(1);
  });

  it("rejects a wrong recovery code", async () => {
    const { cookies, token } = await passwordStep("verify");
    state.mfaRecover = { ok: false, reason: "invalid_code" };
    const res = await post("/login/mfa/recovery", form(token, "nope"), cookies);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain(WRONG);
    expect(events.at(-1)).toEqual(["LOGIN_FAILURE", { clientId: "client-1", providerId: "id-local", reason: "mfa_recovery_invalid" }]);
  });
});

describe("without a valid pending sign-in", () => {
  it("sends back to the login page when there is no MFA cookie", async () => {
    const res = await mfaPage("");
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).toContain(TOO_LONG);
    expect(text).toContain('name="password"');
  });

  it("does the same on POST, and for a cookie of another challenge", async () => {
    const { cookies, token } = await passwordStep("verify");
    const none = await post("/login/mfa/verify", form(token, "123456"), cookies.split("; ")[0]);
    expect(none.status).toBe(401);
    expect(await none.text()).toContain(TOO_LONG);
    const other = await post("/login/mfa/verify", { ...form(token, "123456"), login_challenge: "other-challenge-0123456789" }, cookies);
    expect(other.status).toBe(401);
    expect(await other.text()).toContain(TOO_LONG);
    expect(named("mfaVerify")).toEqual([]);
    expect(named("acceptLogin")).toEqual([]);
  });

  it("rejects POSTs without CSRF", async () => {
    const { cookies } = await passwordStep("verify");
    for (const path of ["/login/mfa/enroll", "/login/mfa/verify", "/login/mfa/recovery", "/login/mfa/continue"]) {
      const res = await post(path, { login_challenge: CH, code: "123456" }, cookies);
      expect(res.status).toBe(403);
    }
    expect(named("mfaVerify")).toEqual([]);
  });
});
