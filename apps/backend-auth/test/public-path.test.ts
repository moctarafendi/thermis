import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/env.js";
import { basePathOf, publicPath, publicUrl } from "../src/api/public-path.js";
import { layout, html } from "../src/api/views.js";

describe("public path helpers", () => {
  it("derives the base path from PUBLIC_URL", () => {
    expect(basePathOf("https://stg-thermis.astra.co.id/auth")).toBe("/auth");
    expect(basePathOf("https://stg-thermis.astra.co.id/auth/")).toBe("/auth");
    expect(basePathOf("https://stg-thermis.astra.co.id")).toBe("");
    expect(basePathOf("http://localhost:3001/")).toBe("");
  });

  it("prefixes app paths and leaves them untouched without a base path", () => {
    expect(publicPath("/auth", "/login?login_challenge=a")).toBe("/auth/login?login_challenge=a");
    expect(publicPath("", "/login")).toBe("/login");
    expect(() => publicPath("/auth", "login")).toThrow();
  });

  it("builds the federation callback URL registered at the IdP", () => {
    expect(publicUrl("https://stg-thermis.astra.co.id/auth", "/federation/callback/astra-ad")).toBe(
      "https://stg-thermis.astra.co.id/auth/federation/callback/astra-ad",
    );
    expect(publicUrl("https://stg-thermis.astra.co.id/auth/", "/federation/callback/x")).toBe(
      "https://stg-thermis.astra.co.id/auth/federation/callback/x",
    );
    expect(publicUrl("http://localhost:3001", "/federation/callback/x")).toBe("http://localhost:3001/federation/callback/x");
  });

  it("layout links the stylesheet under the public prefix", () => {
    expect(layout("t", html`<p>x</p>`, { basePath: "/auth" })).toContain('href="/auth/static/styles.css"');
    expect(layout("t", html`<p>x</p>`)).toContain('href="/static/styles.css"');
  });

  it("loadEnv exposes basePath and secure cookies for an https prefixed URL", () => {
    const env = loadEnv({
      PUBLIC_URL: "https://stg-thermis.astra.co.id/auth",
      HYDRA_ADMIN_URL: "http://hydra:4445",
      INTERNAL_API_URL: "http://api:4001",
      INTERNAL_SERVICE_TOKEN: "x".repeat(32),
      COOKIE_SECRET: Buffer.alloc(32, 1).toString("base64"),
    } as NodeJS.ProcessEnv);
    expect(env.basePath).toBe("/auth");
    expect(env.secureCookies).toBe(true);
  });
});

import { incomingCallbackUrl } from "../src/api/public-path.js";

describe("incomingCallbackUrl", () => {
  it("keeps the /auth prefix although the proxy stripped it from req.originalUrl", () => {
    const url = incomingCallbackUrl("https://stg-thermis.astra.co.id/auth", "astra-ad", "/federation/callback/astra-ad?code=abc&state=xyz");
    expect(url.origin + url.pathname).toBe("https://stg-thermis.astra.co.id/auth/federation/callback/astra-ad");
    expect(url.searchParams.get("code")).toBe("abc");
    expect(url.searchParams.get("state")).toBe("xyz");
  });

  it("does not change anything for an unprefixed PUBLIC_URL", () => {
    const url = incomingCallbackUrl("http://localhost:3001", "p", "/federation/callback/p?code=1");
    expect(url.href).toBe("http://localhost:3001/federation/callback/p?code=1");
  });
});
