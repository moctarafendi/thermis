import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createGateway } from "../server.mjs";
import { createMetrics, startMetricsServer } from "../src/metrics.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

describe("request id and metrics", () => {
  const upstreamSeen = [];
  const logs = [];
  let hydra, gateway, base, metrics;

  before(async () => {
    hydra = http.createServer((req, res) => {
      upstreamSeen.push(req.headers["x-request-id"]);
      if (req.url === "/fail") {
        res.writeHead(502);
        return res.end();
      }
      res.end("ok");
    });
    metrics = createMetrics({ service: "oidc-gateway" });
    gateway = createGateway({
      upstreamUrl: `http://127.0.0.1:${await listen(hydra)}`,
      adminUrl: "http://127.0.0.1:1",
      log: (e) => logs.push(e),
      metrics,
    });
    base = `http://127.0.0.1:${await listen(gateway)}`;
  });

  after(() => {
    gateway.close();
    hydra.close();
  });

  it("takes a safe X-Request-Id, forwards it to Hydra and returns it", async () => {
    const res = await fetch(`${base}/connect/authorize?x=1`, { headers: { "x-request-id": "caller-id-1234" }, redirect: "manual" });
    assert.equal(res.headers.get("x-request-id"), "caller-id-1234");
    assert.equal(upstreamSeen.at(-1), "caller-id-1234");
  });

  it("replaces an unsafe or missing id with a new one", async () => {
    const res = await fetch(`${base}/connect/authorize`, { headers: { "x-request-id": "bad id <x>" }, redirect: "manual" });
    const id = res.headers.get("x-request-id");
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.equal(upstreamSeen.at(-1), id);
  });

  it("log lines written while handling a request carry its id", async () => {
    const dead = createGateway({ upstreamUrl: "http://127.0.0.1:1", adminUrl: "http://127.0.0.1:1", log: (e) => logs.push(e) });
    const port = await listen(dead);
    await fetch(`http://127.0.0.1:${port}/connect/authorize`, { headers: { "x-request-id": "log-me-12345" }, redirect: "manual" });
    dead.close();
    assert.ok(logs.some((l) => l.msg === "upstream request failed" && l.requestId === "log-me-12345"));
  });

  it("counts requests per endpoint (fixed labels) and serves /metrics", async () => {
    await fetch(`${base}/connect/authorize`, { redirect: "manual" });
    await fetch(`${base}/some/random/path/123`, { redirect: "manual" });
    await new Promise((r) => setTimeout(r, 20));
    const server = startMetricsServer(metrics, 0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const text = await (await fetch(`http://127.0.0.1:${server.address().port}/metrics`)).text();
    server.close();
    assert.match(text, /http_requests_total\{service="oidc-gateway",method="GET",route="\/connect\/authorize",status="2xx"\} \d+/);
    assert.match(text, /http_requests_total\{service="oidc-gateway",method="GET",route="other",status="2xx"\} 1/);
    assert.doesNotMatch(text, /random\/path/);
    assert.match(text, /# TYPE http_request_duration_seconds histogram/);
  });
});
