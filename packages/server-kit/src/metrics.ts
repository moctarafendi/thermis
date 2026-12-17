// Prometheus metrics without a dependency: counters, gauges and histograms in the text exposition
// format, served on a separate port (METRICS_PORT) that is never routed publicly. Scraped by the
// Prometheus of the "observability" profile (infra/observability) or the cluster's Prometheus.
// (The gateway and the SAML bridge implement the same format in their own metrics.mjs.)
import http from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";

type Labels = Record<string, string>;
const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

const escape = (v: string) => v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
const key = (labels: Labels) => JSON.stringify(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)));
const fmt = (labels: Labels, extra: Labels = {}) => {
  const all = { ...labels, ...extra };
  const parts = Object.entries(all).map(([k, v]) => `${k}="${escape(String(v))}"`);
  return parts.length ? `{${parts.join(",")}}` : "";
};

export interface Counter {
  inc(labels?: Labels, by?: number): void;
}
export interface Gauge {
  set(value: number, labels?: Labels): void;
}
export interface Histogram {
  observe(seconds: number, labels?: Labels): void;
}

export class MetricsRegistry {
  private readonly renderers: (() => string)[] = [];

  constructor(private readonly defaultLabels: Labels = {}) {}

  counter(name: string, help: string): Counter {
    const values = new Map<string, { labels: Labels; value: number }>();
    this.renderers.push(() =>
      [
        `# HELP ${name} ${help}`,
        `# TYPE ${name} counter`,
        ...[...values.values()].map((v) => `${name}${fmt({ ...this.defaultLabels, ...v.labels })} ${v.value}`),
      ].join("\n"),
    );
    return {
      inc: (labels = {}, by = 1) => {
        const k = key(labels);
        const cur = values.get(k) ?? { labels, value: 0 };
        cur.value += by;
        values.set(k, cur);
      },
    };
  }

  gauge(name: string, help: string, collect?: () => number): Gauge {
    const values = new Map<string, { labels: Labels; value: number }>();
    this.renderers.push(() => {
      if (collect) values.set(key({}), { labels: {}, value: collect() });
      return [
        `# HELP ${name} ${help}`,
        `# TYPE ${name} gauge`,
        ...[...values.values()].map((v) => `${name}${fmt({ ...this.defaultLabels, ...v.labels })} ${v.value}`),
      ].join("\n");
    });
    return { set: (value, labels = {}) => void values.set(key(labels), { labels, value }) };
  }

  histogram(name: string, help: string, buckets = DEFAULT_BUCKETS): Histogram {
    const series = new Map<string, { labels: Labels; counts: number[]; sum: number; count: number }>();
    this.renderers.push(() => {
      const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
      for (const s of series.values()) {
        const labels = { ...this.defaultLabels, ...s.labels };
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
      observe: (seconds, labels = {}) => {
        const k = key(labels);
        const s = series.get(k) ?? { labels, counts: buckets.map(() => 0), sum: 0, count: 0 };
        buckets.forEach((b, i) => {
          if (seconds <= b) s.counts[i]! += 1;
        });
        s.sum += seconds;
        s.count += 1;
        series.set(k, s);
      },
    };
  }

  render(): string {
    return `${this.renderers.map((r) => r()).join("\n")}\n`;
  }
}

/** Process metrics every service exposes (memory, CPU, event loop delay, uptime). */
export function registerProcessMetrics(registry: MetricsRegistry): void {
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const start = Date.now() / 1000;
  registry.gauge("process_resident_memory_bytes", "Resident memory size in bytes.", () => process.memoryUsage().rss);
  registry.gauge("nodejs_heap_used_bytes", "V8 heap in use in bytes.", () => process.memoryUsage().heapUsed);
  registry.gauge("process_cpu_seconds_total", "User and system CPU time spent in seconds.", () => {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1e6;
  });
  registry.gauge("nodejs_eventloop_delay_p99_seconds", "99th percentile event loop delay since the last scrape.", () => {
    const v = loop.percentile(99) / 1e9;
    loop.reset();
    return v;
  });
  registry.gauge("process_start_time_seconds", "Start time of the process since unix epoch in seconds.", () => start);
}

/**
 * Express middleware: http_requests_total and http_request_duration_seconds by method, route pattern
 * (never the raw path, so ids do not explode the series) and status class.
 */
export function httpMetrics(registry: MetricsRegistry) {
  const requests = registry.counter("http_requests_total", "HTTP requests handled.");
  const duration = registry.histogram("http_request_duration_seconds", "HTTP request duration in seconds.");
  return (
    req: { method: string; baseUrl?: string; route?: { path?: string } },
    res: { statusCode: number; on(event: "finish", fn: () => void): unknown },
    next: () => void,
  ) => {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const route = req.route?.path ? `${req.baseUrl ?? ""}${String(req.route.path)}` : "unmatched";
      const labels = { method: req.method, route, status: `${Math.floor(res.statusCode / 100)}xx` };
      requests.inc(labels);
      duration.observe(Number(process.hrtime.bigint() - start) / 1e9, labels);
    });
    next();
  };
}

/** Serves GET /metrics on its own port; returns null when `port` is not set (metrics off). 0 = any free port. */
export function startMetricsServer(registry: MetricsRegistry, port: number | undefined, host = "0.0.0.0"): http.Server | null {
  if (port === undefined || !Number.isInteger(port) || port < 0) return null;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      return void res.end(registry.render());
    }
    res.writeHead(404).end();
  });
  server.listen(port, host);
  return server;
}
