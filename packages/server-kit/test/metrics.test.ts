import { describe, expect, it } from "vitest";
import { httpMetrics, MetricsRegistry, registerProcessMetrics, startMetricsServer } from "../src/metrics";

describe("metrics", () => {
  it("renders counters, gauges and histograms in the Prometheus text format", () => {
    const r = new MetricsRegistry({ service: "test" });
    const c = r.counter("things_total", "Things.");
    c.inc({ kind: "a" });
    c.inc({ kind: "a" }, 2);
    c.inc({ kind: 'q"uote' });
    r.gauge("queue_size", "Queue.").set(7);
    const h = r.histogram("work_seconds", "Work.", [0.1, 1]);
    h.observe(0.05);
    h.observe(0.5);
    const text = r.render();
    expect(text).toContain("# TYPE things_total counter");
    expect(text).toContain('things_total{service="test",kind="a"} 3');
    expect(text).toContain('things_total{service="test",kind="q\\"uote"} 1');
    expect(text).toContain('queue_size{service="test"} 7');
    expect(text).toContain('work_seconds_bucket{service="test",le="0.1"} 1');
    expect(text).toContain('work_seconds_bucket{service="test",le="1"} 2');
    expect(text).toContain('work_seconds_bucket{service="test",le="+Inf"} 2');
    expect(text).toContain('work_seconds_count{service="test"} 2');
  });

  it("http middleware labels by route pattern, never the raw path", () => {
    const r = new MetricsRegistry();
    const mw = httpMetrics(r);
    const finish: (() => void)[] = [];
    const res = { statusCode: 404, on: (_e: "finish", fn: () => void) => finish.push(fn) };
    mw({ method: "GET", baseUrl: "/api/applications", route: { path: "/:id" } }, { ...res, statusCode: 200 }, () => {});
    mw({ method: "GET" }, res, () => {});
    finish.forEach((f) => f());
    const text = r.render();
    expect(text).toContain('http_requests_total{method="GET",route="/api/applications/:id",status="2xx"} 1');
    expect(text).toContain('http_requests_total{method="GET",route="unmatched",status="4xx"} 1');
  });

  it("process metrics and the metrics server (off without a port)", async () => {
    const r = new MetricsRegistry();
    registerProcessMetrics(r);
    expect(r.render()).toMatch(/process_resident_memory_bytes \d+/);
    expect(startMetricsServer(r, undefined)).toBeNull();
    const server = startMetricsServer(r, 0, "127.0.0.1")!;
    await new Promise((res) => server.once("listening", res));
    const port = (server.address() as { port: number }).port;
    const body = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    expect(body).toContain("nodejs_heap_used_bytes");
    expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
    server.close();
  });
});
