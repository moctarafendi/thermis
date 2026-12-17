import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pino } from "pino";
import { createAuthApp } from "../src/app.js";
import { loadEnv } from "../src/env.js";

/**
 * Runs the real Express app the way it runs behind Nginx: PUBLIC_URL carries the /auth prefix, the
 * proxy has already stripped it, so requests arrive as /login, /consent, ... The HTML must point
 * back to /auth/*.
 */
const env = loadEnv({
  PUBLIC_URL: "https://stg-thermis.astra.co.id/auth",
  HYDRA_ADMIN_URL: "http://hydra:4445",
  INTERNAL_API_URL: "http://api:4001",
  INTERNAL_SERVICE_TOKEN: "x".repeat(32),
  COOKIE_SECRET: Buffer.alloc(32, 7).toString("base64"),
  TRUST_PROXY: "uniquelocal",
  NODE_ENV: "test",
} as NodeJS.ProcessEnv);

const app = { id: "a", name: "Demo", status: "ACTIVE", type: "WEB", requirePkce: false, logoUrl: null };
const provider = (type: string, slug: string) => ({
  id: slug,
  slug,
  name: slug,
  type,
  label: `Sign in ${slug}`,
  isDefault: false,
  hasEmailDomains: false,
});

let providers = [provider("ENTRA_ID", "astra-ad"), provider("LOCAL", "local")];
const hydra = {
  getOAuth2LoginRequest: async () => ({
    client: { client_id: "c1" },
    request_url: "https://stg-thermis.astra.co.id/oidc/oauth2/auth?x=1",
    skip: false,
  }),
  getOAuth2LogoutRequest: async () => ({ client: { client_name: "Demo" }, subject: "s" }),
} as never;
const api = { loginContext: async () => ({ registered: true, application: app, providers }), event: () => {} } as never;

let server: Server;
let base: string;
beforeAll(async () => {
  server = createAuthApp({ env, hydra, api, logger: pino({ level: "silent" }) }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const get = (path: string) =>
  fetch(base + path, { redirect: "manual", headers: { "x-forwarded-proto": "https", "x-forwarded-host": "stg-thermis.astra.co.id" } });
const CH = "a".repeat(20);

describe("Backend Auth behind the /auth prefix", () => {
  it("serves the stylesheet at the stripped path and links it with the prefix", async () => {
    expect((await get("/static/styles.css")).status).toBe(200);
    const html = await (await get(`/login?login_challenge=${CH}`)).text();
    expect(html).toContain('href="/auth/static/styles.css"');
    expect(html).not.toContain('href="/static/styles.css"');
  });

  it("login page: provider link and local form use /auth", async () => {
    providers = [provider("ENTRA_ID", "astra-ad"), provider("LOCAL", "local")];
    const html = await (await get(`/login?login_challenge=${CH}`)).text();
    expect(html).toContain(`href="/auth/login/federate?login_challenge=${CH}&amp;provider=astra-ad"`);
    expect(html).toContain('action="/auth/login/local"');
    expect(html).not.toMatch(/(action|href)="\/(login|consent|logout|static)/);
  });

  it("a single external provider redirects to the prefixed federate URL", async () => {
    providers = [provider("ENTRA_ID", "astra-ad")];
    const res = await get(`/login?login_challenge=${CH}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/auth/login/federate?login_challenge=${CH}&provider=astra-ad`);
  });

  it("logout page posts to /auth/logout", async () => {
    const html = await (await get(`/logout?logout_challenge=${CH}`)).text();
    expect(html).toContain('action="/auth/logout"');
  });

  it("error page and 404 page keep the stylesheet prefix", async () => {
    expect(await (await get("/error?error=x")).text()).toContain('href="/auth/static/styles.css"');
    const nf = await get("/does-not-exist");
    expect(nf.status).toBe(404);
    expect(await nf.text()).toContain('href="/auth/static/styles.css"');
  });

  it("an unmatched federation callback shows the expired page (no crash, no internal URL)", async () => {
    const res = await get("/federation/callback/astra-ad?state=short&code=1");
    expect(res.status).toBe(400);
    expect(await res.text()).not.toMatch(/localhost|127\.0\.0\.1/);
  });

  it("cookies are Secure and use the __Host- prefix (Path=/, no Domain) under https", async () => {
    providers = [provider("ENTRA_ID", "astra-ad"), provider("LOCAL", "local")];
    const res = await get(`/login?login_challenge=${CH}`);
    const cookie = res.headers.getSetCookie().find((c) => c.includes("thermis_csrf"))!;
    expect(cookie).toMatch(/^__Host-thermis_csrf=/);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).not.toMatch(/Domain=/i);
  });
});
