import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createGateway } from "../server.mjs";
import { DEFAULT_UPSTREAM_TIMEOUT_MS } from "../src/constants.mjs";
import { configFromEnv } from "../src/main.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

describe("UPSTREAM_TIMEOUT_MS", () => {
  it("defaults to 10 s (the value that was fixed in code) and accepts 1 s to 2 minutes", () => {
    assert.equal(DEFAULT_UPSTREAM_TIMEOUT_MS, 10_000);
    assert.equal(configFromEnv({}).upstreamTimeoutMs, 10_000);
    assert.equal(configFromEnv({ UPSTREAM_TIMEOUT_MS: "30000" }).upstreamTimeoutMs, 30_000);
    assert.equal(configFromEnv({ UPSTREAM_TIMEOUT_MS: "500" }).upstreamTimeoutMs, 10_000, "below 1 s falls back to the default");
    assert.equal(configFromEnv({ UPSTREAM_TIMEOUT_MS: "600000" }).upstreamTimeoutMs, 10_000, "above 2 minutes falls back to the default");
  });

  describe("a Hydra that never answers", () => {
    const hanging = [];
    let hydra, gateway, base;

    before(async () => {
      hydra = http.createServer((req, res) => hanging.push(res));
      const hydraPort = await listen(hydra);
      gateway = createGateway({
        upstreamUrl: `http://127.0.0.1:${hydraPort}`,
        adminUrl: `http://127.0.0.1:${hydraPort}`,
        upstreamTimeoutMs: 300,
        log: () => {},
      });
      base = `http://127.0.0.1:${await listen(gateway)}`;
    });

    after(() => {
      for (const r of hanging) r.destroy();
      for (const s of [gateway, hydra]) {
        s.closeAllConnections?.();
        s.close();
      }
    });

    for (const path of ["/connect/userinfo", "/.well-known/openid-configuration"]) {
      it(`${path}: 502 after the configured timeout, not the default 10 s`, async () => {
        const started = Date.now();
        const res = await fetch(`${base}${path}`, { headers: { authorization: "Bearer x" } });
        const took = Date.now() - started;
        assert.equal(res.status, 502);
        assert.ok(took >= 250 && took < 3000, `took ${took} ms`);
      });
    }
  });
});
