import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pino } from "pino";
import { ResponseError } from "@ory/hydra-client-fetch";
import { createAuthApp } from "../src/app.js";
import { dotnetLocalIso, pickCaseInsensitive, queryValue } from "../src/api/duende-compat.js";
import { loadEnv } from "../src/env.js";
import type { ChangePasswordTarget, PasswordHistoryResult } from "../src/infrastructure/internal-api.js";

const env = loadEnv({
  PUBLIC_URL: "https://stg-thermis.astra.co.id/auth",
  HYDRA_ADMIN_URL: "http://hydra:4445",
  INTERNAL_API_URL: "http://api:4001",
  INTERNAL_SERVICE_TOKEN: "x".repeat(32),
  COOKIE_SECRET: Buffer.alloc(32, 9).toString("base64"),
  TRUST_PROXY: "uniquelocal",
  NODE_ENV: "test",
} as NodeJS.ProcessEnv);

const RETURN = "https://app.example.com/index.html";
let clients: Record<string, string[]> = {};
let historyResult: PasswordHistoryResult = { outcome: "unauthorized" };
let lastHistoryCall: unknown = null;
let target: ChangePasswordTarget = { result: "invalid_email" };
let lastTargetEmail: string | null = null;

const hydra = {
  getOAuth2Client: async ({ id }: { id: string }) => {
    if (!clients[id]) throw new ResponseError(new Response("{}", { status: 404 }), "not found");
    return { client_id: id, redirect_uris: clients[id] };
  },
} as never;
const api = {
  passwordHistory: async (body: unknown) => ((lastHistoryCall = body), historyResult),
  changePasswordTarget: async (email: string) => ((lastTargetEmail = email), target),
  event: () => {},
} as never;

let server: Server;
let base: string;
beforeAll(async () => {
  server = createAuthApp({ env, hydra, api, logger: pino({ level: "silent" }) }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  clients = { "app-1": [RETURN, "https://app.example.com/callback"] };
  target = { result: "ok", url: "https://b2c.example.com/changepassword", providerId: "p1", source: "default_b2c" };
  lastTargetEmail = null;
});

const post = (body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
  fetch(`${base}/api/PasswordHistory`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("duende-compat helpers", () => {
  it("reads names case-insensitively, like ASP.NET binding", () => {
    expect(pickCaseInsensitive({ UserName: "a" }, "username")).toBe("a");
    expect(queryValue({ ReturnUrl: "x" }, "returnurl")).toBe("x");
    expect(queryValue({}, "email")).toBe("");
  });

  it("formats local DateTime values like System.Text.Json", () => {
    const d = new Date(2026, 11, 3, 15, 33, 0, 120);
    const offset = -d.getTimezoneOffset();
    const tz = `${offset >= 0 ? "+" : "-"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}:${String(Math.abs(offset) % 60).padStart(2, "0")}`;
    expect(dotnetLocalIso(d)).toBe(`2026-12-03T15:33:00.12${tz}`);
    expect(dotnetLocalIso(new Date(2026, 0, 1, 0, 0, 0, 0))).toBe(`2026-01-01T00:00:00${tz}`);
  });
});

describe("POST /api/PasswordHistory", () => {
  it("forwards Username/Password/ApiKey in any case and returns the stored row (Duende shape)", async () => {
    historyResult = {
      outcome: "ok",
      row: {
        id: 7,
        username: "Budi@x.com",
        password: "AAAhash",
        createdDate: "2026-12-03T08:00:00.000Z",
        expiredDate: "2027-02-03T08:00:00.000Z",
      },
    };
    const res = await post({ Username: "Budi@x.com", PASSWORD: "Pw#1", apiKey: "k" });
    expect(res.status).toBe(200);
    expect(lastHistoryCall).toEqual({ username: "Budi@x.com", password: "Pw#1", apiKey: "k" });
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["id", "username", "password", "createdDate", "expiredDate"]);
    expect(body).toMatchObject({ id: 7, username: "Budi@x.com", password: "AAAhash" });
    expect(new Date(body.createdDate).toISOString()).toBe("2026-12-03T08:00:00.000Z");
  });

  it("answers a policy rejection with HTTP 400 and status 409 in the body", async () => {
    historyResult = { outcome: "rejected", code: "PASSWORD_SAME_AS_HISTORY", userMessage: "password can't be same from 3 previous one" };
    const res = await post({ username: "a@x.com", password: "p", apiKey: "k" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["version", "status", "userMessage", "code", "requestId"]);
    expect(body).toMatchObject({
      version: "1.0.0",
      status: 409,
      code: "PASSWORD_SAME_AS_HISTORY",
      userMessage: "password can't be same from 3 previous one",
    });
  });

  it("answers a bad API key with 401 ProblemDetails", async () => {
    historyResult = { outcome: "unauthorized" };
    const res = await post({ username: "a@x.com", password: "p", apiKey: "wrong" });
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toMatch(/application\/problem\+json/);
    expect(await res.json()).toMatchObject({ status: 401, title: "Unauthorized" });
  });

  it("rejects non-JSON (415) and malformed JSON (400) before calling the API", async () => {
    lastHistoryCall = null;
    expect((await post("username=a", { "content-type": "application/x-www-form-urlencoded" })).status).toBe(415);
    expect((await post("{not json", { "content-type": "application/json" })).status).toBe(400);
    expect(lastHistoryCall).toBeNull();
  });

  it("is routed case-insensitively and GET answers Ok", async () => {
    historyResult = { outcome: "invalid", userMessage: "username and password are required" };
    const res = await fetch(`${base}/api/passwordhistory`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(400);
    expect(await (await fetch(`${base}/api/PasswordHistory`)).text()).toBe("Ok");
  });
});

describe("GET /Account/ChangePassword and /Account/CallbackChangePassword", () => {
  const get = (path: string, cookie?: string) => fetch(base + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const changeUrl = (q: Record<string, string>) => `/Account/ChangePassword?${new URLSearchParams(q)}`;

  it("shows the Duende invalid page without clientid, for unknown clients and unregistered return URLs", async () => {
    const cases: Record<string, string>[] = [
      { email: "a@x.com", returnurl: RETURN },
      { email: "a@x.com", returnurl: RETURN, clientid: "nope" },
      { email: "a@x.com", returnurl: "https://evil.example/", clientid: "app-1" },
    ];
    for (const q of cases) {
      const res = await get(changeUrl(q));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Invalid url change password");
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("redirects to the provider's change password page and returns via the callback with '#'", async () => {
    const res = await get(`/account/changepassword?Email=budi%40x.com&ReturnUrl=${encodeURIComponent(RETURN)}&ClientId=app-1`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://b2c.example.com/changepassword");
    expect(lastTargetEmail).toBe("budi@x.com");
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^__Host-thermis_change_pwd=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Secure/i);
    expect(setCookie).not.toContain(encodeURIComponent(RETURN)); // encrypted, not the plain URL

    const back = await get("/Account/CallbackChangePassword", setCookie.split(";")[0]);
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe(`${RETURN}#`);
  });

  it("keeps the cookie but shows the invalid page when the e-mail has no change password target", async () => {
    target = { result: "invalid_email" };
    const res = await get(changeUrl({ email: "not-an-email", returnurl: RETURN, clientid: "app-1" }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Invalid url change password");
    expect(res.headers.get("set-cookie")).toMatch(/thermis_change_pwd=/);
  });

  it("refuses the callback without a valid cookie, or when the return URL is no longer registered", async () => {
    expect((await get("/Account/CallbackChangePassword")).status).toBe(400);
    expect((await get("/Account/CallbackChangePassword", "__Host-thermis_change_pwd=forged")).status).toBe(400);

    const res = await get(changeUrl({ email: "budi@x.com", returnurl: RETURN, clientid: "app-1" }));
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    clients["app-1"] = ["https://app.example.com/callback"];
    expect((await get("/Account/CallbackChangePassword", cookie)).status).toBe(400);
  });
});
