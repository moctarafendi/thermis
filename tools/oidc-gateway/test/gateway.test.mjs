import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createGateway } from "../server.mjs";

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const readText = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });

describe("oidc-gateway", () => {
  const seen = [];
  let hydraPublic, hydraAdmin, gateway, base;

  before(async () => {
    // Fake Hydra public port: records the path it receives.
    hydraPublic = http.createServer(async (req, res) => {
      seen.push({ method: req.method, url: req.url });
      if (req.url === "/.well-known/openid-configuration") {
        res.setHeader("content-type", "application/json");
        return res.end(
          JSON.stringify({
            issuer: "http://localhost:4444",
            authorization_endpoint: "http://localhost:4444/oauth2/auth",
            token_endpoint: "http://localhost:4444/oauth2/token",
            userinfo_endpoint: "http://localhost:4444/userinfo",
            jwks_uri: "http://localhost:4444/.well-known/jwks.json",
            end_session_endpoint: "http://localhost:4444/oauth2/sessions/logout",
            revocation_endpoint: "http://localhost:4444/oauth2/revoke",
            scopes_supported: ["openid"],
          }),
        );
      }
      if (req.url.startsWith("/oauth2/auth")) {
        res.writeHead(302, { location: "http://localhost:3001/login?login_challenge=abc" });
        return res.end();
      }
      if (req.url === "/oauth2/token") {
        const body = await readText(req);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ echoed: body }));
      }
      res.statusCode = 200;
      res.end(`native:${req.url}`);
    });

    // Fake Hydra admin: "good" is a valid caller, "live" is a live token, everything else inactive.
    hydraAdmin = http.createServer(async (req, res) => {
      if (req.url.startsWith("/admin/clients")) {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify([{ client_id: "app-c", allowed_cors_origins: ["https://app-c.example.com/"] }, { client_id: "m2m" }]));
      }
      assert.equal(req.url, "/admin/oauth2/introspect");
      const form = new URLSearchParams(await readText(req));
      const token = form.get("token");
      res.setHeader("content-type", "application/json");
      if (token === "good") return res.end(JSON.stringify({ active: true, client_id: "api-resource", scope: "introspect" }));
      if (token === "live") {
        return res.end(JSON.stringify({ active: true, client_id: "app-a", sub: "user-1", scope: form.get("scope") ?? "" }));
      }
      res.end(JSON.stringify({ active: false }));
    });

    const [pubPort, adminPort] = await Promise.all([listen(hydraPublic), listen(hydraAdmin)]);
    gateway = createGateway({
      upstreamUrl: `http://127.0.0.1:${pubPort}`,
      adminUrl: `http://127.0.0.1:${adminPort}`,
      log: () => {},
    });
    base = `http://127.0.0.1:${await listen(gateway)}`;
  });

  after(() => {
    for (const s of [gateway, hydraPublic, hydraAdmin]) s.close();
  });

  it("rewrites /connect/* paths to Hydra's native paths", async () => {
    const cases = [
      ["/connect/userinfo", "native:/userinfo"],
      ["/.well-known/openid-configuration/jwks", "native:/.well-known/jwks.json"],
      ["/connect/endsession?id_token_hint=x", "native:/oauth2/sessions/logout?id_token_hint=x"],
      ["/connect/revocation", "native:/oauth2/revoke"],
    ];
    for (const [path, expected] of cases) {
      const res = await fetch(base + path);
      assert.equal(await res.text(), expected, path);
    }
  });

  it("keeps the query string and does not follow redirects on /connect/authorize", async () => {
    const res = await fetch(`${base}/connect/authorize?client_id=a&state=abcd1234`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.match(res.headers.get("location"), /login_challenge=abc/);
    assert.equal(seen.at(-1).url, "/oauth2/auth?client_id=a&state=abcd1234");
  });

  it("forwards POST bodies to /connect/token", async () => {
    const res = await fetch(`${base}/connect/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
    });
    assert.deepEqual(await res.json(), { echoed: "grant_type=client_credentials" });
  });

  it("passes native Hydra paths through unchanged", async () => {
    assert.equal(await (await fetch(`${base}/oauth2/auth?x=1`, { redirect: "manual" })).status, 302);
    assert.equal(await (await fetch(`${base}/health/ready`)).text(), "native:/health/ready");
  });

  it("rewrites the discovery document", async () => {
    const doc = await (await fetch(`${base}/.well-known/openid-configuration`)).json();
    assert.equal(doc.authorization_endpoint, "http://localhost:4444/connect/authorize");
    assert.equal(doc.token_endpoint, "http://localhost:4444/connect/token");
    assert.equal(doc.userinfo_endpoint, "http://localhost:4444/connect/userinfo");
    assert.equal(doc.jwks_uri, "http://localhost:4444/.well-known/openid-configuration/jwks");
    assert.equal(doc.end_session_endpoint, "http://localhost:4444/connect/endsession");
    assert.equal(doc.revocation_endpoint, "http://localhost:4444/connect/revocation");
    assert.equal(doc.introspection_endpoint, "http://localhost:4444/connect/introspect");
    assert.equal(doc.issuer, "http://localhost:4444");
  });

  describe("CORS from registered clients", () => {
    const allowed = "https://app-c.example.com";

    it("answers the preflight for an origin registered on a client", async () => {
      const res = await fetch(`${base}/connect/userinfo`, {
        method: "OPTIONS",
        headers: { origin: allowed, "access-control-request-method": "GET", "access-control-request-headers": "authorization" },
      });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get("access-control-allow-origin"), allowed);
      assert.match(res.headers.get("access-control-allow-headers"), /Authorization/);
      assert.equal(res.headers.get("access-control-allow-credentials"), null);
    });

    it("adds CORS headers to discovery, JWKS and proxied responses", async () => {
      for (const path of ["/.well-known/openid-configuration", "/.well-known/openid-configuration/jwks", "/connect/token"]) {
        const res = await fetch(base + path, path === "/connect/token" ? { method: "POST", headers: { origin: allowed, "content-type": "application/x-www-form-urlencoded" }, body: "a=1" } : { headers: { origin: allowed } });
        assert.equal(res.headers.get("access-control-allow-origin"), allowed, path);
        assert.match(res.headers.get("vary") ?? "", /Origin/, path);
      }
    });

    it("does not allow an origin no client registered", async () => {
      const res = await fetch(`${base}/.well-known/openid-configuration`, { headers: { origin: "https://evil.example" } });
      assert.equal(res.headers.get("access-control-allow-origin"), null);
    });
  });

  it("never proxies the admin API", async () => {
    assert.equal((await fetch(`${base}/admin/clients`)).status, 404);
  });

  describe("/connect/introspect", () => {
    const post = (body, headers = {}) =>
      fetch(`${base}/connect/introspect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body,
      });

    it("requires POST", async () => {
      assert.equal((await fetch(`${base}/connect/introspect`)).status, 405);
    });

    it("rejects callers without a bearer token", async () => {
      const res = await post("token=live");
      assert.equal(res.status, 401);
      assert.match(res.headers.get("www-authenticate"), /Bearer/);
    });

    it("rejects callers whose token is not active", async () => {
      assert.equal((await post("token=live", { authorization: "Bearer nope" })).status, 401);
    });

    it("rejects a missing token parameter", async () => {
      assert.equal((await post("", { authorization: "Bearer good" })).status, 400);
    });

    it("rejects non-form content types", async () => {
      const res = await fetch(`${base}/connect/introspect`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer good" },
        body: "{}",
      });
      assert.equal(res.status, 415);
    });

    it("returns the RFC 7662 response for an active token", async () => {
      const res = await post("token=live&token_type_hint=access_token", { authorization: "Bearer good" });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = await res.json();
      assert.equal(body.active, true);
      assert.equal(body.sub, "user-1");
    });

    it("returns active:false for an unknown token", async () => {
      const res = await post("token=unknown", { authorization: "Bearer good" });
      assert.deepEqual(await res.json(), { active: false });
    });

    it("rejects oversized bodies", async () => {
      const res = await post(`token=${"a".repeat(20_000)}`, { authorization: "Bearer good" });
      assert.equal(res.status, 413);
    });
  });
});
