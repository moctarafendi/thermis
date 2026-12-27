import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createGateway, extractClientId, parseOrigin } from "../server.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const readText = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });

describe("oidc-gateway", () => {
  const seen = [];
  const introspected = [];
  const tokenCalls = []; // client_credentials checks of Basic introspection callers (client ids "intro-*")
  const logs = [];
  let hydraPublic, hydraAdmin, gateway, base, upstreamUrl, adminUrl;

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
      const basicId = /^basic /i.test(req.headers.authorization ?? "")
        ? Buffer.from(req.headers.authorization.slice(6), "base64").toString("utf8")
        : "";
      if (req.method === "POST" && req.url === "/oauth2/token" && basicId.startsWith("intro-")) {
        const colon = basicId.indexOf(":");
        const id = decodeURIComponent(basicId.slice(0, colon));
        const secret = basicId.slice(colon + 1);
        tokenCalls.push({ authorization: req.headers.authorization, body: await readText(req) });
        const reply = (status, body) => {
          res.statusCode = status;
          if (typeof body !== "string") res.setHeader("content-type", "application/json");
          res.end(typeof body === "string" ? body : JSON.stringify(body));
        };
        if (secret !== "s3cr3t-Value") return reply(401, { error: "invalid_client" });
        if (id === "intro-down") return reply(500, "oops");
        if (id === "intro-throttled") return reply(429, { error: "slow_down" });
        if (id === "intro-missing") return reply(404, "404 page not found");
        if (id === "intro-hook") return reply(500, { error: "access_denied", error_description: "denied by hook" });
        const ok = { access_token: "cc", token_type: "bearer", expires_in: id === "intro-short" ? 1 : 3600 };
        if (id === "intro-burst") return setTimeout(() => reply(200, ok), 50);
        return reply(200, ok);
      }
      if (req.url === "/oauth2/token") {
        const body = await readText(req);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ echoed: body }));
      }
      if (req.method === "POST" && req.url.startsWith("/oauth2/sessions/logout")) {
        const body = await readText(req);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ url: req.url, body, length: req.headers["content-length"] ?? null }));
      }
      res.statusCode = 200;
      res.end(`native:${req.url}`);
    });

    // Fake Hydra admin: "good" is a valid caller, "live" is a live token, everything else inactive.
    hydraAdmin = http.createServer(async (req, res) => {
      if (req.url.startsWith("/admin/clients/")) {
        res.setHeader("content-type", "application/json");
        if (decodeURIComponent(req.url.slice("/admin/clients/".length)) !== "app-c") return ((res.statusCode = 404), res.end("{}"));
        return res.end(JSON.stringify({ client_id: "app-c", allowed_cors_origins: ["https://app-c.example.com/"] }));
      }
      if (req.url.startsWith("/admin/clients")) {
        res.setHeader("content-type", "application/json");
        return res.end(
          JSON.stringify([{ client_id: "app-c", allowed_cors_origins: ["https://app-c.example.com/"] }, { client_id: "m2m" }]),
        );
      }
      assert.equal(req.url, "/admin/oauth2/introspect");
      const form = new URLSearchParams(await readText(req));
      const token = form.get("token");
      introspected.push(token);
      res.setHeader("content-type", "application/json");
      if (token === "good") return res.end(JSON.stringify({ active: true, client_id: "api-resource", scope: "introspect" }));
      if (token === "live") {
        return res.end(JSON.stringify({ active: true, client_id: "app-a", sub: "user-1", scope: form.get("scope") ?? "" }));
      }
      res.end(JSON.stringify({ active: false }));
    });

    const [pubPort, adminPort] = await Promise.all([listen(hydraPublic), listen(hydraAdmin)]);
    upstreamUrl = `http://127.0.0.1:${pubPort}`;
    adminUrl = `http://127.0.0.1:${adminPort}`;
    gateway = createGateway({ upstreamUrl, adminUrl, log: (entry) => logs.push(entry) });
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

  describe("/connect/endsession without id_token_hint (Duende behaviour)", () => {
    const get = async (qs) => (await fetch(`${base}/connect/endsession${qs}`)).text();

    it("drops post_logout_redirect_uri and state when id_token_hint is empty", async () => {
      assert.equal(
        await get("?id_token_hint=&post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%2F&state=xyz"),
        "native:/oauth2/sessions/logout",
      );
    });

    it("treats a missing or whitespace-only hint the same way and keeps unrelated parameters", async () => {
      assert.equal(
        await get("?post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%2F&ui_locales=id"),
        "native:/oauth2/sessions/logout?ui_locales=id",
      );
      assert.equal(await get("?id_token_hint=%20%20&state=abc"), "native:/oauth2/sessions/logout");
      assert.equal(await get("?id_token_hint="), "native:/oauth2/sessions/logout");
    });

    it("never touches a request with a non-blank hint, or without any logout parameter", async () => {
      assert.equal(
        await get("?id_token_hint=eyJ.a.b&post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%2F&state=s"),
        "native:/oauth2/sessions/logout?id_token_hint=eyJ.a.b&post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%2F&state=s",
      );
      assert.equal(await get("?id_token_hint=undefined&state=s"), "native:/oauth2/sessions/logout?id_token_hint=undefined&state=s");
      assert.equal(await get(""), "native:/oauth2/sessions/logout");
    });

    it("applies to a form POST (body and query) and fixes the content-length", async () => {
      const res = await fetch(`${base}/connect/endsession?state=q`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "id_token_hint=&post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%2F&client_id=app-a",
      });
      const echoed = await res.json();
      assert.equal(echoed.url, "/oauth2/sessions/logout");
      assert.equal(echoed.body, "client_id=app-a");
      assert.equal(echoed.length, String("client_id=app-a".length));
    });

    it("forwards a form POST with a hint unchanged", async () => {
      const body = "id_token_hint=eyJ.a.b&post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%2F";
      const res = await fetch(`${base}/connect/endsession`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      assert.equal((await res.json()).body, body);
    });

    it("leaves Hydra's native logout path alone", async () => {
      assert.equal(
        await (await fetch(`${base}/oauth2/sessions/logout?id_token_hint=&state=abc`)).text(),
        "native:/oauth2/sessions/logout?id_token_hint=&state=abc",
      );
    });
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
    assert.deepEqual(doc.introspection_endpoint_auth_methods_supported, ["client_secret_basic", "bearer"]);
    assert.equal(doc.issuer, "http://localhost:4444");
  });

  it("caches the discovery document instead of asking Hydra every time", async () => {
    const upstreamCalls = () => seen.filter((s) => s.url === "/.well-known/openid-configuration").length;
    await fetch(`${base}/.well-known/openid-configuration`);
    const before = upstreamCalls();
    const docs = await Promise.all(
      Array.from({ length: 5 }, () => fetch(`${base}/.well-known/openid-configuration`).then((r) => r.json())),
    );
    assert.equal(upstreamCalls(), before);
    for (const doc of docs) assert.equal(doc.token_endpoint, "http://localhost:4444/connect/token");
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
        const res = await fetch(
          base + path,
          path === "/connect/token"
            ? {
                method: "POST",
                headers: { origin: allowed, "content-type": "application/x-www-form-urlencoded" },
                body: "client_id=app-c&a=1",
              }
            : { headers: { origin: allowed } },
        );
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

    it("remembers an active caller but always checks the introspected token", async () => {
      await post("token=live", { authorization: "Bearer good" });
      introspected.length = 0;
      for (let i = 0; i < 3; i++) assert.equal((await post("token=live", { authorization: "Bearer good" })).status, 200);
      assert.deepEqual(introspected, ["live", "live", "live"]);
    });

    it("never remembers an inactive caller", async () => {
      introspected.length = 0;
      for (let i = 0; i < 2; i++) assert.equal((await post("token=live", { authorization: "Bearer nope" })).status, 401);
      assert.deepEqual(introspected, ["nope", "nope"]);
    });

    it("returns active:false for an unknown token", async () => {
      const res = await post("token=unknown", { authorization: "Bearer good" });
      assert.deepEqual(await res.json(), { active: false });
    });

    it("rejects oversized bodies", async () => {
      const res = await post(`token=${"a".repeat(20_000)}`, { authorization: "Bearer good" });
      assert.equal(res.status, 413);
    });

    describe("with Authorization: Basic (Duende-style caller)", () => {
      const postTo = (baseUrl, body, headers = {}) =>
        fetch(`${baseUrl}/connect/introspect`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
          body,
        });
      const startGateway = async (extra) => {
        const server = createGateway({ upstreamUrl, adminUrl, log: () => {}, ...extra });
        return { server, url: `http://127.0.0.1:${await listen(server)}` };
      };

      it("accepts Basic client credentials and returns the RFC 7662 response", async () => {
        const res = await post("token=live", { authorization: basic("intro-good") });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.active, true);
        assert.equal(body.sub, "user-1");
        assert.equal(tokenCalls.at(-1).body, "grant_type=client_credentials");
      });

      it("forwards the Basic header to Hydra unchanged and logs the decoded client id", async () => {
        const header = `Basic ${Buffer.from("intro-a%3Ab:s3cr3t-Value").toString("base64")}`;
        assert.equal((await post("token=live", { authorization: header })).status, 200);
        assert.equal(tokenCalls.at(-1).authorization, header);
        assert.ok(logs.some((l) => l.msg === "token introspected" && l.caller === "intro-a:b" && l.auth === "basic"));
      });

      it("accepts a lower-case basic scheme", async () => {
        const header = `basic ${Buffer.from("intro-lower:s3cr3t-Value").toString("base64")}`;
        assert.equal((await post("token=live", { authorization: header })).status, 200);
      });

      it("rejects a wrong secret with 401 invalid_client and both challenges", async () => {
        const res = await post("token=live", { authorization: basic("intro-good", "wrong") });
        assert.equal(res.status, 401);
        assert.deepEqual(await res.json(), { error: "invalid_client", error_description: "Client authentication failed" });
        assert.equal(res.headers.get("www-authenticate"), 'Basic realm="introspection", Bearer realm="introspection"');
      });

      it("rejects a malformed Basic header without calling Hydra", async () => {
        const before = tokenCalls.length;
        for (const authorization of ["Basic !!!", `Basic ${Buffer.from("no-colon").toString("base64")}`, "Basic"]) {
          assert.equal((await post("token=live", { authorization })).status, 401, authorization);
        }
        assert.equal(tokenCalls.length, before);
      });

      it("answers 502 when Hydra fails, never 401", async () => {
        const res = await post("token=live", { authorization: basic("intro-down") });
        assert.equal(res.status, 502);
        assert.equal((await res.json()).error, "server_error");
      });

      it("answers 502 for a 4xx that says nothing about the credentials (404, 429)", async () => {
        for (const id of ["intro-throttled", "intro-missing"]) {
          assert.equal((await post("token=live", { authorization: basic(id) })).status, 502, id);
        }
      });

      it("treats a token-hook denial as 401 even with a 5xx status", async () => {
        assert.equal((await post("token=live", { authorization: basic("intro-hook") })).status, 401);
      });

      it("remembers a verified caller but always re-verifies a rejected one", async () => {
        const callsFor = (id) => tokenCalls.filter((c) => c.authorization === basic(id) || c.authorization === basic(id, "wrong")).length;
        for (let i = 0; i < 3; i++) assert.equal((await post("token=live", { authorization: basic("intro-cache") })).status, 200);
        assert.equal(callsFor("intro-cache"), 1);
        for (let i = 0; i < 2; i++) await post("token=live", { authorization: basic("intro-cache", "wrong") });
        assert.equal(callsFor("intro-cache"), 3);
      });

      it("never remembers a caller past the token's expires_in", async () => {
        await post("token=live", { authorization: basic("intro-short") });
        await new Promise((r) => setTimeout(r, 1_100));
        await post("token=live", { authorization: basic("intro-short") });
        assert.equal(tokenCalls.filter((c) => c.authorization === basic("intro-short")).length, 2);
      });

      it("verifies concurrent requests with the same credentials once", async () => {
        const results = await Promise.all(Array.from({ length: 5 }, () => post("token=live", { authorization: basic("intro-burst") })));
        assert.deepEqual(
          results.map((r) => r.status),
          [200, 200, 200, 200, 200],
        );
        assert.equal(tokenCalls.filter((c) => c.authorization === basic("intro-burst")).length, 1);
      });

      it("keeps the secret and the header out of the logs", async () => {
        await post("token=live", { authorization: basic("intro-logs") });
        await post("token=live", { authorization: basic("intro-logs", "wrong") });
        const text = JSON.stringify(logs);
        assert.ok(!text.includes("s3cr3t-Value"));
        assert.ok(!text.includes(Buffer.from("intro-logs:s3cr3t-Value").toString("base64")));
        assert.ok(
          logs.some(
            (l) =>
              l.msg === "introspection caller rejected" && l.caller === "intro-logs" && l.status === 401 && l.reason === "invalid_client",
          ),
        );
      });

      it("sends INTROSPECT_REQUIRED_SCOPE with the client_credentials request", async () => {
        const scoped = await startGateway({ introspectRequiredScope: "introspect" });
        try {
          assert.equal((await postTo(scoped.url, "token=live", { authorization: basic("intro-scoped") })).status, 200);
          assert.equal(tokenCalls.at(-1).body, "grant_type=client_credentials&scope=introspect");
        } finally {
          scoped.server.close();
        }
      });

      it("rejects Basic when INTROSPECT_BASIC_AUTH is off and says so in discovery", async () => {
        const off = await startGateway({ introspectBasicAuth: false });
        try {
          const before = tokenCalls.length;
          const res = await postTo(off.url, "token=live", { authorization: basic("intro-good") });
          assert.equal(res.status, 401);
          assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="introspection"');
          assert.equal(tokenCalls.length, before);
          const doc = await (await fetch(`${off.url}/.well-known/openid-configuration`)).json();
          assert.deepEqual(doc.introspection_endpoint_auth_methods_supported, ["bearer"]);
        } finally {
          off.server.close();
        }
      });
    });
  });
});

const basic = (id, secret = "s3cr3t-Value") => `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;

describe("extractClientId", () => {
  const form = "application/x-www-form-urlencoded";
  it("reads the Basic username", () => {
    assert.deepEqual(extractClientId({ authorization: basic("client-A") }), { ok: true, clientId: "client-A" });
  });
  it("form-decodes URL-encoded Basic credentials (RFC 6749 2.3.1)", () => {
    const enc = Buffer.from("client%3AE%2Fx+y:se%3Acret").toString("base64");
    assert.deepEqual(extractClientId({ authorization: `Basic ${enc}` }), { ok: true, clientId: "client:E/x y" });
  });
  it("reads client_id from a form body", () => {
    assert.deepEqual(extractClientId({ contentType: `${form}; charset=utf-8`, body: "grant_type=authorization_code&client_id=spa-1" }), {
      ok: true,
      clientId: "spa-1",
    });
  });
  it("accepts matching ids and rejects conflicting ones", () => {
    assert.equal(extractClientId({ authorization: basic("a"), contentType: form, body: "client_id=a" }).ok, true);
    assert.deepEqual(extractClientId({ authorization: basic("a"), contentType: form, body: "client_id=b" }), {
      ok: false,
      reason: "conflicting_client_id",
    });
    assert.deepEqual(extractClientId({ contentType: form, body: "client_id=a&client_id=b" }), { ok: false, reason: "duplicate_client_id" });
  });
  it("rejects malformed or unsupported authentication", () => {
    const b64 = (v) => `Basic ${Buffer.from(v).toString("base64")}`;
    for (const authorization of [
      "Basic !!!",
      "Basic abc",
      "Basic",
      b64("nocolon"),
      b64(":secret"),
      b64("a%zz:s"),
      `Basic ${Buffer.from([0xff, 0x3a]).toString("base64")}`,
    ]) {
      assert.equal(extractClientId({ authorization }).reason, "malformed_basic", authorization);
    }
    assert.equal(extractClientId({ authorization: "Bearer abc" }).reason, "unsupported_auth");
    assert.equal(extractClientId({ contentType: "application/json", body: '{"client_id":"a"}' }).reason, "no_client_id");
    assert.equal(extractClientId({}).reason, "no_client_id");
  });
  it("never echoes the secret", () => {
    assert.doesNotMatch(JSON.stringify(extractClientId({ authorization: basic("a", "TOPSECRET") })), /TOPSECRET/);
  });
});

describe("parseOrigin", () => {
  it("accepts only plain serialised origins for requests", () => {
    assert.equal(parseOrigin("https://app-a.example.com", { canonical: true }), "https://app-a.example.com");
    assert.equal(parseOrigin("https://App-A.Example.com", { canonical: true }), "https://app-a.example.com"); // host case is insignificant; the normalised form is what is compared and returned
    for (const bad of [
      "null",
      "",
      "not a url",
      "https://a.example.com/path",
      "https://a.example.com/",
      "https://a.example.com?x=1",
      "https://a.example.com#f",
      "https://u:p@a.example.com",
      "ftp://a.example.com",
      "https://a.example.com:443",
      "https://a.example.com\n",
      "javascript:alert(1)",
    ]) {
      assert.equal(parseOrigin(bad, { canonical: true }), null, bad);
    }
  });
  it("normalises registered values", () => {
    assert.equal(parseOrigin("https://App-C.example.com/"), "https://app-c.example.com");
    assert.equal(parseOrigin("https://a.example.com:443"), "https://a.example.com");
    assert.equal(parseOrigin("https://a.example.com/app"), null);
  });
});

describe("per-client token CORS", () => {
  const A = "https://app-a.example.com";
  const B = "https://app-b.example.com";
  const clients = new Map();
  const tokenHits = [];
  const adminHits = [];
  const logs = [];
  let hydraPublic, hydraAdmin, gateway, base, failAdmin;

  const reset = () => {
    clients.clear();
    clients.set("client-A", { client_id: "client-A", allowed_cors_origins: [A] });
    clients.set("client-B", { client_id: "client-B", allowed_cors_origins: [B + "/"] });
    clients.set("client-C", { client_id: "client-C" });
    clients.set("client:E/x y", { client_id: "client:E/x y", allowed_cors_origins: [A] });
    failAdmin = false;
    tokenHits.length = adminHits.length = logs.length = 0;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const token = ({
    origin,
    auth,
    body = "grant_type=client_credentials",
    path = "/connect/token",
    type = "application/x-www-form-urlencoded",
  }) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": type, ...(origin === undefined ? {} : { origin }), ...(auth ? { authorization: auth } : {}) },
      body,
    });

  before(async () => {
    hydraPublic = http.createServer(async (req, res) => {
      if (req.url === "/oauth2/token" && req.method === "POST") {
        const body = await readText(req);
        tokenHits.push({ body, authorization: req.headers.authorization });
        res.setHeader("content-type", "application/json");
        // Hydra's own CORS header must be replaced by the gateway's decision.
        res.setHeader("access-control-allow-origin", "https://hydra-own.example.com");
        return res.end(JSON.stringify({ echoed: body, authorization: req.headers.authorization ?? null }));
      }
      res.end(`native:${req.url}`);
    });
    hydraAdmin = http.createServer((req, res) => {
      adminHits.push(req.url);
      res.setHeader("content-type", "application/json");
      if (failAdmin) return ((res.statusCode = 500), res.end("{}"));
      if (req.url.startsWith("/admin/clients/")) {
        const c = clients.get(decodeURIComponent(req.url.slice("/admin/clients/".length)));
        return c ? res.end(JSON.stringify(c)) : ((res.statusCode = 404), res.end("{}"));
      }
      res.end(JSON.stringify([...clients.values()]));
    });
    const [pub, adm] = await Promise.all([listen(hydraPublic), listen(hydraAdmin)]);
    gateway = createGateway({
      upstreamUrl: `http://127.0.0.1:${pub}`,
      adminUrl: `http://127.0.0.1:${adm}`,
      corsCacheMs: 60,
      log: (e) => logs.push(e),
    });
    base = `http://127.0.0.1:${await listen(gateway)}`;
  });
  after(() => {
    for (const s of [gateway, hydraPublic, hydraAdmin]) s.close();
  });

  const matrix = [
    [A, "client-A", true],
    [B, "client-B", true],
    [A, "client-B", false],
    [B, "client-A", false],
    [A, "client-C", false],
    ["https://unknown.example.com", "client-A", false],
    [A, "no-such-client", false],
  ];
  for (const [origin, client, ok] of matrix) {
    it(`${ok ? "allows" : "rejects"} ${origin} for ${client}`, async () => {
      reset();
      await sleep(70); // drop entries cached by earlier cases
      const res = await token({ origin, auth: basic(client) });
      if (ok) {
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("access-control-allow-origin"), origin);
        assert.match(res.headers.get("vary"), /Origin/);
        assert.equal(res.headers.get("access-control-allow-credentials"), null);
        assert.equal(tokenHits.length, 1);
      } else {
        assert.equal(res.status, 403);
        assert.equal(res.headers.get("access-control-allow-origin"), null);
        assert.equal(tokenHits.length, 0, "rejected request must not reach Hydra");
      }
    });
  }

  it("only looks up the identified client, never the global list", async () => {
    reset();
    await sleep(70);
    await token({ origin: B, auth: basic("client-B") });
    assert.deepEqual(adminHits, ["/admin/clients/client-B"]);
  });

  it("continues the normal flow without an Origin (no CORS headers, Hydra authenticates)", async () => {
    reset();
    const res = await token({ auth: basic("client-A") });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://hydra-own.example.com");
    assert.equal(tokenHits.length, 1);
    assert.equal((await token({})).status, 200); // not even a client id: Hydra decides
  });

  it("forwards the original body and Authorization header byte for byte", async () => {
    reset();
    await sleep(70);
    const grants = [
      "grant_type=authorization_code&code=abc&redirect_uri=https%3A%2F%2Fapp-a.example.com%2Fcb&code_verifier=v3rifier&client_id=client-A",
      "grant_type=refresh_token&refresh_token=r%2Ft&client_id=client-A",
      "grant_type=client_credentials&scope=a+b&client_id=client-A",
    ];
    for (const body of grants) {
      const res = await token({ origin: A, body, auth: body.includes("code_verifier") ? undefined : basic("client-A") });
      assert.equal(res.status, 200);
      assert.equal(tokenHits.at(-1).body, body);
    }
    assert.equal(tokenHits.at(-1).authorization, basic("client-A"));
  });

  it("identifies public / client_secret_post clients by the form body", async () => {
    reset();
    await sleep(70);
    assert.equal((await token({ origin: A, body: "client_id=client-A&grant_type=authorization_code" })).status, 200);
    assert.equal((await token({ origin: B, body: "client_id=client-A&grant_type=authorization_code" })).status, 403);
  });

  it("handles URL-encoded client credentials", async () => {
    reset();
    await sleep(70);
    const auth = `Basic ${Buffer.from("client%3AE%2Fx+y:s%3Acret").toString("base64")}`;
    assert.equal((await token({ origin: A, auth })).status, 200);
    assert.deepEqual(adminHits, ["/admin/clients/client%3AE%2Fx%20y"]);
  });

  it("rejects conflicting Basic and body client ids, even if the origin fits one of them", async () => {
    reset();
    const res = await token({ origin: A, auth: basic("client-A"), body: "client_id=client-B&grant_type=client_credentials" });
    assert.equal(res.status, 400);
    assert.equal(tokenHits.length, 0);
  });

  it("rejects malformed or unsupported auth and unidentifiable clients for Origin requests", async () => {
    reset();
    const bad = [
      { auth: "Basic !!!" },
      { auth: `Basic ${Buffer.from("nocolon").toString("base64")}` },
      { auth: "Bearer abc", body: "client_id=client-A" },
      { body: "grant_type=client_credentials" },
      { body: '{"client_id":"client-A"}', type: "application/json" },
    ];
    for (const b of bad) {
      const res = await token({ origin: A, ...b });
      assert.equal(res.status, 400, JSON.stringify(b));
      assert.equal(res.headers.get("access-control-allow-origin"), null);
    }
    assert.equal(tokenHits.length, 0);
    assert.equal(adminHits.length, 0, "no fallback to a global list");
  });

  it("rejects scheme and port mismatches", async () => {
    reset();
    await sleep(70);
    for (const origin of ["http://app-a.example.com", "https://app-a.example.com:8443"]) {
      assert.equal((await token({ origin, auth: basic("client-A") })).status, 403, origin);
    }
    assert.equal(tokenHits.length, 0);
  });

  it("rejects malformed, null, path and substring origins", async () => {
    reset();
    await sleep(70);
    for (const origin of [
      "null",
      "not a url",
      "",
      `${A}/path`,
      `${A}.evil.com`,
      `https://evil.com#${A}`,
      `https://x.${A.slice(8)}`,
      `${A}, ${B}`,
    ]) {
      assert.equal((await token({ origin, auth: basic("client-A") })).status, 403, JSON.stringify(origin));
    }
    assert.equal(tokenHits.length, 0);
  });

  it("applies to the native /oauth2/token path, including encoded and trailing-slash variants", async () => {
    reset();
    await sleep(70);
    for (const path of ["/oauth2/token", "/oauth2/%74oken", "/oauth2/token/", "/connect/token/"]) {
      assert.equal((await token({ origin: B, auth: basic("client-A"), path })).status, 403, path);
    }
    assert.equal(tokenHits.length, 0);
    assert.equal((await token({ origin: A, auth: basic("client-A"), path: "/oauth2/token" })).status, 200);
  });

  it("fails closed when the Hydra Admin lookup fails, without using stale data", async () => {
    reset();
    await sleep(70);
    assert.equal((await token({ origin: A, auth: basic("client-A") })).status, 200); // warms the cache
    await sleep(70); // entry expires
    failAdmin = true;
    tokenHits.length = 0;
    const res = await token({ origin: A, auth: basic("client-A") });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    assert.equal(tokenHits.length, 0);
    failAdmin = false;
    assert.equal((await token({ origin: A, auth: basic("client-A") })).status, 200); // recovers
  });

  it("refreshes a client's CORS policy after the cache expires", async () => {
    reset();
    await sleep(70);
    assert.equal((await token({ origin: A, auth: basic("client-A") })).status, 200);
    clients.set("client-A", { client_id: "client-A", allowed_cors_origins: [B] });
    assert.equal((await token({ origin: A, auth: basic("client-A") })).status, 200, "still cached within the TTL");
    await sleep(80);
    assert.equal((await token({ origin: A, auth: basic("client-A") })).status, 403);
    assert.equal((await token({ origin: B, auth: basic("client-A") })).status, 200);
  });

  it("rejects a lookup that answers for a different client", async () => {
    reset();
    await sleep(70);
    clients.set("client-A", { client_id: "client-B", allowed_cors_origins: [A] });
    assert.equal((await token({ origin: A, auth: basic("client-A") })).status, 503);
  });

  describe("OPTIONS preflight", () => {
    const preflight = (origin) =>
      fetch(`${base}/connect/token`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
      });
    it("answers for an origin registered by at least one client, without granting a token", async () => {
      reset();
      await sleep(70);
      const res = await preflight(B);
      assert.equal(res.status, 204);
      assert.equal(res.headers.get("access-control-allow-origin"), B);
      assert.equal(res.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
      assert.match(res.headers.get("access-control-allow-headers"), /Authorization/);
      assert.equal(res.headers.get("access-control-allow-credentials"), null);
      // ...yet the actual request with another client is still refused.
      assert.equal((await token({ origin: B, auth: basic("client-A") })).status, 403);
    });
    it("does not answer for an unknown or malformed origin", async () => {
      reset();
      for (const origin of ["https://unknown.example.com", "null", `${A}/x`]) {
        const res = await preflight(origin);
        assert.notEqual(res.status, 204, origin);
        assert.equal(res.headers.get("access-control-allow-origin"), null, origin);
      }
    });
  });

  it("keeps CORS behaviour of other endpoints unchanged", async () => {
    reset();
    await sleep(70);
    for (const path of ["/.well-known/openid-configuration/jwks", "/connect/userinfo", "/connect/revocation"]) {
      const res = await fetch(base + path, { headers: { origin: B } });
      assert.equal(res.headers.get("access-control-allow-origin"), B, path);
    }
  });

  it("writes no secrets, tokens or Authorization headers to the logs", async () => {
    reset();
    await sleep(70);
    await token({
      origin: B,
      auth: basic("client-A", "s3cr3t-Value"),
      body: "grant_type=authorization_code&code=AUTHCODE123&client_secret=s3cr3t-Value",
    });
    failAdmin = true;
    await sleep(70);
    await token({ origin: A, auth: basic("client-A", "s3cr3t-Value") });
    assert.ok(logs.length >= 2);
    const dump = JSON.stringify(logs);
    for (const needle of ["s3cr3t-Value", "AUTHCODE123", "Basic ", basic("client-A", "s3cr3t-Value").slice(6)]) {
      assert.ok(!dump.includes(needle), `log contains ${needle}`);
    }
  });
});

describe("userinfo shaping (USERINFO_OMIT_CLAIMS)", () => {
  const userinfo = { sub: "u-1", aud: ["c"], iat: 1, iss: "https://iss", rat: 2, auth_time: 3, email: "a@b.c", name: "A B" };
  let hydra, plain, shaped, plainBase, shapedBase, mode;
  before(async () => {
    hydra = http.createServer((req, res) => {
      if (req.url !== "/userinfo") return res.end(`native:${req.url}`);
      if (mode === "jwt") return (res.setHeader("content-type", "application/jwt"), res.end("a.b.c"));
      if (mode === "401")
        return ((res.statusCode = 401), res.setHeader("content-type", "application/json"), res.end('{"error":"invalid_token"}'));
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(userinfo));
    });
    const hp = await listen(hydra);
    const cfg = { upstreamUrl: `http://127.0.0.1:${hp}`, adminUrl: "http://127.0.0.1:1", dynamicCors: false, log: () => {} };
    plain = createGateway(cfg);
    shaped = createGateway({ ...cfg, userinfoOmitClaims: ["aud", "iat", "iss", "rat", "sub", " "] });
    plainBase = `http://127.0.0.1:${await listen(plain)}`;
    shapedBase = `http://127.0.0.1:${await listen(shaped)}`;
  });
  after(() => [hydra, plain, shaped].forEach((s) => s.close()));

  it("leaves the response unchanged by default", async () => {
    mode = "json";
    assert.deepEqual(await (await fetch(`${plainBase}/connect/userinfo`)).json(), userinfo);
  });
  it("removes the configured claims (never sub) on both userinfo paths, GET and POST", async () => {
    mode = "json";
    const expected = { sub: "u-1", auth_time: 3, email: "a@b.c", name: "A B" };
    for (const [path, method] of [
      ["/connect/userinfo", "GET"],
      ["/userinfo", "GET"],
      ["/connect/userinfo", "POST"],
    ]) {
      const res = await fetch(shapedBase + path, { method });
      assert.deepEqual(await res.json(), expected, `${method} ${path}`);
    }
  });
  it("keeps a correct content-length and leaves signed (JWT) and error responses alone", async () => {
    mode = "json";
    const res = await fetch(`${shapedBase}/connect/userinfo`);
    const text = await res.text();
    assert.equal(Number(res.headers.get("content-length")), Buffer.byteLength(text));
    mode = "jwt";
    assert.equal(await (await fetch(`${shapedBase}/connect/userinfo`)).text(), "a.b.c");
    mode = "401";
    const err = await fetch(`${shapedBase}/connect/userinfo`);
    assert.equal(err.status, 401);
    assert.deepEqual(await err.json(), { error: "invalid_token" });
  });
});

describe("JWKS cache (JWKS_CACHE_SECONDS)", () => {
  const KEYS = JSON.stringify({ keys: [{ kid: "k1", kty: "RSA", use: "sig", n: "AQAB", e: "AQAB" }] });
  let hydra, cached, uncached, cachedBase, uncachedBase;
  let calls = 0;
  let mode = "ok"; // ok | fail
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

  before(async () => {
    hydra = http.createServer((req, res) => {
      if (req.url !== "/.well-known/jwks.json") return res.end("other");
      calls++;
      if (mode === "fail") {
        res.statusCode = 503;
        return res.end("down");
      }
      res.setHeader("content-type", "application/json");
      res.end(KEYS);
    });
    const port = await listen(hydra);
    const make = (jwksCacheMs) =>
      createGateway({
        upstreamUrl: `http://127.0.0.1:${port}`,
        adminUrl: "http://127.0.0.1:9",
        dynamicCors: false,
        jwksCacheMs,
        log: () => {},
      });
    cached = make(150);
    uncached = make(0);
    cachedBase = `http://127.0.0.1:${await listen(cached)}`;
    uncachedBase = `http://127.0.0.1:${await listen(uncached)}`;
  });

  after(() => {
    for (const s of [cached, uncached, hydra]) s.close();
  });

  it("asks Hydra once for many requests, on both JWKS paths", async () => {
    calls = 0;
    mode = "ok";
    const paths = ["/.well-known/openid-configuration/jwks", "/.well-known/jwks.json"];
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => fetch(cachedBase + paths[i % 2])));
    for (const res of responses) {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/json");
      assert.equal(res.headers.get("cache-control"), "public, max-age=0");
      assert.equal(await res.text(), KEYS);
    }
    assert.equal(calls, 1);
    const head = await fetch(`${cachedBase}/.well-known/jwks.json`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(calls, 1);
  });

  it("refreshes after the TTL and serves the cached key set while Hydra is down", async () => {
    await sleepMs(200);
    mode = "fail";
    const res = await fetch(`${cachedBase}/.well-known/openid-configuration/jwks`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), KEYS);
    assert.ok(calls >= 2, "the expired copy triggered a refresh");
    mode = "ok";
  });

  it("proxies Hydra's answer when nothing is cached yet, and never caches errors", async () => {
    mode = "fail";
    const fresh = createGateway({
      upstreamUrl: `http://127.0.0.1:${hydra.address().port}`,
      adminUrl: "http://127.0.0.1:9",
      dynamicCors: false,
      log: () => {},
    });
    const base = `http://127.0.0.1:${await listen(fresh)}`;
    try {
      const res = await fetch(`${base}/.well-known/openid-configuration/jwks`);
      assert.equal(res.status, 503);
      assert.equal(await res.text(), "down");
      mode = "ok";
      assert.equal(await (await fetch(`${base}/.well-known/openid-configuration/jwks`)).text(), KEYS);
    } finally {
      fresh.close();
      mode = "ok";
    }
  });

  it("is off with 0: every request reaches Hydra", async () => {
    calls = 0;
    for (let i = 0; i < 3; i++) assert.equal(await (await fetch(`${uncachedBase}/.well-known/openid-configuration/jwks`)).text(), KEYS);
    assert.equal(calls, 3);
  });
});

describe("GATEWAY_WORKERS", () => {
  it("parses a count, 'auto', and falls back to one process", async () => {
    const { workerCount } = await import("../server.mjs");
    assert.equal(workerCount(undefined, 8), 1);
    assert.equal(workerCount("", 8), 1);
    assert.equal(workerCount("4", 8), 4);
    assert.equal(workerCount("auto", 8), 8);
    assert.equal(workerCount("AUTO", 1), 1);
    assert.equal(workerCount("0", 8), 1);
    assert.equal(workerCount("-2", 8), 1);
    assert.equal(workerCount("many", 8), 1);
    assert.equal(workerCount("500", 8), 64);
  });
});

describe("upstream concurrency limit (UPSTREAM_MAX_INFLIGHT)", () => {
  it("createLimiter: grants up to max, queues FIFO, times out, and can be disabled", async () => {
    const { createLimiter } = await import("../server.mjs");
    const l = createLimiter(2, 50);
    const a = await l.acquire();
    const b = await l.acquire();
    assert.deepEqual(l.stats(), { active: 2, waiting: 0 });
    const c = l.acquire();
    assert.equal(l.stats().waiting, 1);
    a();
    a(); // releasing twice is harmless
    const cr = await c;
    assert.equal(typeof cr, "function");
    assert.deepEqual(l.stats(), { active: 2, waiting: 0 });
    assert.equal(await l.acquire(), null); // waited 50 ms, nothing freed
    b();
    cr();
    assert.deepEqual(l.stats(), { active: 0, waiting: 0 });
    const off = createLimiter(0, 10);
    await Promise.all(Array.from({ length: 100 }, () => off.acquire()));
  });

  it("holds requests beyond the limit in a queue and answers 503 when the wait is too long", async () => {
    let open = 0;
    let maxOpen = 0;
    const hydra = http.createServer((req, res) => {
      open++;
      maxOpen = Math.max(maxOpen, open);
      setTimeout(() => {
        open--;
        res.end(`ok:${req.url}`);
      }, 120);
    });
    const port = await listen(hydra);
    const make = (queueTimeoutMs) =>
      createGateway({
        upstreamUrl: `http://127.0.0.1:${port}`,
        adminUrl: "http://127.0.0.1:9",
        dynamicCors: false,
        upstreamMaxInflight: 2,
        upstreamQueueTimeoutMs: queueTimeoutMs,
        log: () => {},
      });
    const patient = make(5_000);
    const impatient = make(30);
    const pBase = `http://127.0.0.1:${await listen(patient)}`;
    const iBase = `http://127.0.0.1:${await listen(impatient)}`;
    try {
      const all = await Promise.all(Array.from({ length: 6 }, (_, i) => fetch(`${pBase}/userinfo?i=${i}`).then((r) => r.text())));
      assert.deepEqual(
        all,
        Array.from({ length: 6 }, (_, i) => `ok:/userinfo?i=${i}`),
      );
      assert.equal(maxOpen, 2, "never more than the limit open at Hydra");

      const results = await Promise.all(Array.from({ length: 4 }, () => fetch(`${iBase}/userinfo`)));
      const statuses = results.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 200, 503, 503]);
      const busy = results.find((r) => r.status === 503);
      assert.equal(busy.headers.get("retry-after"), "1");
      assert.equal((await busy.json()).error, "temporarily_unavailable");
    } finally {
      for (const s of [patient, impatient, hydra]) s.close();
    }
  });
});
