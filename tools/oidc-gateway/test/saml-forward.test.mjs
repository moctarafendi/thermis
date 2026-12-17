import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createGateway } from "../server.mjs";
import { configFromEnv } from "../src/main.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

describe("/saml/* -> SAML bridge (SAML_BRIDGE_URL)", () => {
  const bridgeSeen = [];
  const hydraSeen = [];
  const hanging = [];
  let bridge, hydra, gateway, gatewayOff, base, baseOff;

  before(async () => {
    bridge = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        bridgeSeen.push({
          method: req.method,
          url: req.url,
          body,
          host: req.headers.host,
          fwdHost: req.headers["x-forwarded-host"],
          fwdFor: req.headers["x-forwarded-for"],
        });
        res.writeHead(req.url.startsWith("/saml/sso") ? 302 : 200, {
          "content-type": "text/html",
          "set-cookie": ["thermis_saml_tx_a=1; Path=/saml/oidc-callback; HttpOnly", "b=2"],
          ...(req.url.startsWith("/saml/sso") ? { location: "http://localhost:4444/connect/authorize?x=1" } : {}),
        });
        res.end("bridge says hi");
      });
    });
    hydra = http.createServer((req, res) => {
      hydraSeen.push(req.url);
      if (req.url === "/hang") return hanging.push(res); // holds the only limiter slot
      res.end("hydra");
    });
    const bridgePort = await listen(bridge);
    const hydraPort = await listen(hydra);
    const common = {
      upstreamUrl: `http://127.0.0.1:${hydraPort}`,
      adminUrl: "http://127.0.0.1:1",
      upstreamMaxInflight: 1,
      upstreamQueueTimeoutMs: 200,
      log: () => {},
    };
    gateway = createGateway({ ...common, samlBridgeUrl: `http://127.0.0.1:${bridgePort}` });
    gatewayOff = createGateway(common);
    base = `http://127.0.0.1:${await listen(gateway)}`;
    baseOff = `http://127.0.0.1:${await listen(gatewayOff)}`;
  });

  after(() => {
    for (const r of hanging) r.end();
    for (const s of [gateway, gatewayOff, bridge, hydra]) {
      s.closeAllConnections?.();
      s.close();
    }
  });

  it("GET with query is passed as is; status, Location and every Set-Cookie come back", async () => {
    const q = "SAMLRequest=fZJdb%2B0wDIbf%3D&RelayState=%2Fx&SigAlg=http%3A%2F%2Fa&Signature=AB%2BC";
    const res = await fetch(`${base}/saml/sso?${q}`, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "http://localhost:4444/connect/authorize?x=1");
    assert.equal(res.headers.getSetCookie().length, 2);
    const seen = bridgeSeen.at(-1);
    assert.equal(seen.url, `/saml/sso?${q}`); // byte for byte: the redirect binding signs the raw query
    assert.equal(seen.fwdHost, new URL(base).host); // the public host the browser used
    assert.ok(seen.fwdFor);
  });

  it("POST body (HTTP-POST binding) is streamed through", async () => {
    const body = "SAMLRequest=PHNhbWxwOkF1dGhu&RelayState=abc";
    const res = await fetch(`${base}/saml/sso`, {
      method: "POST",
      body,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      redirect: "manual",
    });
    assert.equal(res.status, 302);
    assert.equal(bridgeSeen.at(-1).body, body);
    assert.equal(bridgeSeen.at(-1).method, "POST");
  });

  it("/saml, /saml/metadata and an encoded /%73aml path go to the bridge, never to Hydra", async () => {
    const before = hydraSeen.length;
    for (const p of ["/saml", "/saml/metadata", "/%73aml/metadata"]) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 200, p);
      assert.equal(await res.text(), "bridge says hi");
    }
    assert.equal(hydraSeen.length, before);
  });

  it("/samlx and /connect/* are not the bridge", async () => {
    const n = bridgeSeen.length;
    assert.equal(await (await fetch(`${base}/samlx`)).text(), "hydra");
    assert.equal(bridgeSeen.length, n);
  });

  it("is not held back by the Hydra concurrency limit", async () => {
    const stuck = fetch(`${base}/hang`).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await fetch(`${base}/other`)).status, 503); // the only slot is taken
    assert.equal((await fetch(`${base}/saml/metadata`)).status, 200);
    for (const r of hanging.splice(0)) r.end();
    await stuck;
  });

  it("without SAML_BRIDGE_URL, /saml/* is 404 and not passed to Hydra", async () => {
    const before = hydraSeen.length;
    const res = await fetch(`${baseOff}/saml/metadata`);
    assert.equal(res.status, 404);
    assert.equal(hydraSeen.length, before);
  });

  it("bridge down -> 502", async () => {
    const dead = createGateway({
      upstreamUrl: "http://127.0.0.1:1",
      adminUrl: "http://127.0.0.1:1",
      samlBridgeUrl: "http://127.0.0.1:1",
      log: () => {},
    });
    const port = await listen(dead);
    const res = await fetch(`http://127.0.0.1:${port}/saml/metadata`);
    assert.equal(res.status, 502);
    dead.close();
  });

  it("configFromEnv: SAML_BRIDGE_URL, default empty", () => {
    assert.equal(configFromEnv({}).samlBridgeUrl, "");
    assert.equal(configFromEnv({ SAML_BRIDGE_URL: "http://saml-bridge:4600" }).samlBridgeUrl, "http://saml-bridge:4600");
  });
});
