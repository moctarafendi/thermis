// Prometheus metrics, same format and names as packages/server-kit/src/metrics.ts (copy of tools/oidc-gateway/src/metrics.mjs; this
// service has no dependencies and no build step, so it carries its own small copy). Served on
// METRICS_PORT (GET /metrics), never routed publicly.
import http from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const escape = (v) => String(v).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
const key = (labels) => JSON.stringify(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)));
const fmt = (labels, extra = {}) => {
  const parts = Object.entries({ ...labels, ...extra }).map(([k, v]) => `${k}="${escape(v)}"`);
  return parts.length ? `{${parts.join(",")}}` : "";
};

export function createMetrics(defaultLabels = {}) {
  const renderers = [];

  /** One metric family; `collect` (gauges) refreshes its value just before each scrape. */
  const series = (name, help, type, collect) => {
    const values = new Map();
    renderers.push(() => {
      if (collect) values.set(key({}), { labels: {}, value: collect() });
      const lines = [...values.values()].map((v) => `${name}${fmt({ ...defaultLabels, ...v.labels })} ${v.value}`);
      return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines].join("\n");
    });
    return values;
  };

  return {
    counter(name, help) {
      const values = series(name, help, "counter");
      return {
        inc(labels = {}, by = 1) {
          const k = key(labels);
          const cur = values.get(k) ?? { labels, value: 0 };
          cur.value += by;
          values.set(k, cur);
        },
      };
    },
    gauge(name, help, collect) {
      const values = series(name, help, "gauge", collect);
      return { set: (value, labels = {}) => values.set(key(labels), { labels, value }) };
    },
    histogram(name, help, buckets = DEFAULT_BUCKETS) {
      const all = new Map();
      renderers.push(() => {
        const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
        for (const s of all.values()) {
          const labels = { ...defaultLabels, ...s.labels };
          buckets.forEach((b, i) => lines.push(`${name}_bucket${fmt(labels, { le: String(b) })} ${s.counts[i]}`));
          lines.push(
            `${name}_bucket${fmt(labels, { le: "+Inf" })} ${s.count}`,
            `${name}_sum${fmt(labels)} ${s.sum}`,
            `${name}_count${fmt(labels)} ${s.count}`,
          );
        }
        return lines.join("\n");
      });
      return {
        observe(seconds, labels = {}) {
          const k = key(labels);
          const s = all.get(k) ?? { labels, counts: buckets.map(() => 0), sum: 0, count: 0 };
          buckets.forEach((b, i) => {
            if (seconds <= b) s.counts[i] += 1;
          });
          s.sum += seconds;
          s.count += 1;
          all.set(k, s);
        },
      };
    },
    render: () => `${renderers.map((r) => r()).join("\n")}\n`,
  };
}

/** Process metrics every Thermis service exposes. */
export function registerProcessMetrics(metrics) {
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const start = Date.now() / 1000;
  metrics.gauge("process_resident_memory_bytes", "Resident memory size in bytes.", () => process.memoryUsage().rss);
  metrics.gauge("nodejs_heap_used_bytes", "V8 heap in use in bytes.", () => process.memoryUsage().heapUsed);
  metrics.gauge("process_cpu_seconds_total", "User and system CPU time spent in seconds.", () => {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1e6;
  });
  metrics.gauge("nodejs_eventloop_delay_p99_seconds", "99th percentile event loop delay since the last scrape.", () => {
    const v = loop.percentile(99) / 1e9;
    loop.reset();
    return v;
  });
  metrics.gauge("process_start_time_seconds", "Start time of the process since unix epoch in seconds.", () => start);
}

/** Records http_requests_total / http_request_duration_seconds for one request; `route` is a fixed label. */
export function httpMetrics(metrics) {
  const requests = metrics.counter("http_requests_total", "HTTP requests handled.");
  const duration = metrics.histogram("http_request_duration_seconds", "HTTP request duration in seconds.");
  return (req, res, route) => {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const labels = { method: req.method, route, status: `${Math.floor(res.statusCode / 100)}xx` };
      requests.inc(labels);
      duration.observe(Number(process.hrtime.bigint() - start) / 1e9, labels);
    });
  };
}

/** GET /metrics on its own port; null when `port` is not set (0 = any free port). */
export function startMetricsServer(metrics, port, host = "0.0.0.0") {
  if (port === undefined || port === null || !Number.isInteger(port) || port < 0) return null;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      return void res.end(metrics.render());
    }
    res.writeHead(404).end();
  });
  server.listen(port, host);
  return server;
}
