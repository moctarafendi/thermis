// Process start-up: configuration from the environment, optional worker cluster, crash logging.
import cluster from "node:cluster";
import { availableParallelism } from "node:os";
import { DEFAULT_UPSTREAM_TIMEOUT_MS } from "./constants.mjs";
import { createGateway } from "./gateway.mjs";
import { createLog, logOptionsFromEnv } from "./logger.mjs";
import { createMetrics, registerProcessMetrics, startMetricsServer } from "./metrics.mjs";

/** GATEWAY_WORKERS: a positive number, or "auto" for one worker per CPU. Anything else means 1. */
export const workerCount = (value, cpus = availableParallelism()) => {
  if (value === undefined || value === "") return 1;
  if (String(value).trim().toLowerCase() === "auto") return Math.max(1, cpus);
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 64) : 1;
};

/**
 * A number from the environment. Empty (docker-compose passes an unset `${VAR:-}` as ""), not a
 * number, or outside [min, max] means `fallback`: Number("") is 0, which would silently turn a
 * timeout or a TTL off.
 */
export const numberFromEnv = (value, fallback, min = -Infinity, max = Infinity) => {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

export const configFromEnv = (env = process.env) => ({
  upstreamUrl: env.UPSTREAM_URL ?? "http://127.0.0.1:4446",
  adminUrl: env.HYDRA_ADMIN_URL ?? "http://127.0.0.1:4445",
  introspectRequiredScope: env.INTROSPECT_REQUIRED_SCOPE ?? "",
  // /connect/introspect also accepts `Authorization: Basic` (an M2M client, checked with Hydra); "false" turns it off.
  introspectBasicAuth: env.INTROSPECT_BASIC_AUTH !== "false",
  corsAllowedOrigins: (env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean),
  corsCacheMs: numberFromEnv(env.CORS_CACHE_SECONDS, 30, 0) * 1000,
  dynamicCors: env.CORS_FROM_CLIENTS !== "false",
  statePadding: env.STATE_PADDING !== "false",
  userinfoOmitClaims: (env.USERINFO_OMIT_CLAIMS ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean),
  discoveryCacheMs: numberFromEnv(env.DISCOVERY_CACHE_SECONDS, 60, 0) * 1000,
  introspectCallerCacheMs: numberFromEnv(env.INTROSPECT_CALLER_CACHE_SECONDS, 30, 0) * 1000,
  jwksCacheMs: numberFromEnv(env.JWKS_CACHE_SECONDS, 30, 0) * 1000,
  upstreamMaxInflight: numberFromEnv(env.UPSTREAM_MAX_INFLIGHT, 0, 0),
  upstreamQueueTimeoutMs: numberFromEnv(env.UPSTREAM_QUEUE_TIMEOUT_MS, 5000, 0),
  // A request to Hydra (or the SAML bridge) gives up after this long: 1 s to 2 minutes, default 10 s.
  upstreamTimeoutMs: numberFromEnv(env.UPSTREAM_TIMEOUT_MS, DEFAULT_UPSTREAM_TIMEOUT_MS, 1000, 120_000),
  // Token cache (src/token-cache.mjs): off | memory | store (Redis). Unset: store once CACHE_STORE_URL
  // is set (docker-compose), memory otherwise (a local gateway without Redis).
  tokenCache:
    String(env.TOKEN_CACHE ?? "")
      .trim()
      .toLowerCase() || (env.CACHE_STORE_URL ? "store" : "memory"),
  // Memory mode, and the memory fallback of store mode while the store is skipped.
  tokenCacheMs: numberFromEnv(env.TOKEN_CACHE_SECONDS, 5, 0) * 1000,
  tokenCacheUserinfo: env.TOKEN_CACHE_USERINFO !== "false",
  tokenCacheMaxEntries: numberFromEnv(env.TOKEN_CACHE_MAX_ENTRIES, 50000, 1),
  cacheStoreUrl: env.CACHE_STORE_URL ?? "",
  cacheKeySecret: env.CACHE_KEY_SECRET ?? "",
  // Store mode. The TTL is capped at 1 hour: the management API's revocation markers live 24 hours.
  cacheStoreTtlMs: numberFromEnv(env.CACHE_STORE_TTL_SECONDS, 300, 1, 3600) * 1000,
  cacheStoreTimeoutMs: numberFromEnv(env.CACHE_STORE_TIMEOUT_MS, 100, 10, 10_000),
  cacheBreakerWindowMs: numberFromEnv(env.CACHE_BREAKER_WINDOW_SECONDS, 10, 1, 600) * 1000,
  cacheBreakerMinCalls: numberFromEnv(env.CACHE_BREAKER_MIN_CALLS, 20, 1),
  cacheBreakerFailureRatio: numberFromEnv(env.CACHE_BREAKER_FAILURE_RATIO, 0.5, 0.01, 1),
  // SAML bridge (tools/saml-bridge) behind /saml/*; empty = /saml/* answers 404.
  samlBridgeUrl: env.SAML_BRIDGE_URL ?? "",
});

/** Starts the gateway (one process, or a primary with GATEWAY_WORKERS workers sharing the port). */
export function start(env = process.env) {
  const log = createLog(logOptionsFromEnv(env));
  const config = { ...configFromEnv(env), log };
  const port = Number(env.PORT ?? 4444);
  const host = env.HOST ?? "0.0.0.0";
  const workers = workerCount(env.GATEWAY_WORKERS);

  // An error nothing caught is logged before the process ends (a worker is then restarted by the primary).
  process.on("uncaughtException", (err) => {
    log({ level: "fatal", msg: "uncaught exception", error: err.message, stack: err.stack });
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    log({ level: "error", msg: "unhandled promise rejection", error: reason instanceof Error ? reason.message : String(reason) });
  });

  if (workers > 1 && cluster.isPrimary) {
    // Round-robin in the primary on every platform (Windows otherwise leaves it to the OS, which
    // tends to give most connections to one worker).
    cluster.schedulingPolicy = cluster.SCHED_RR;
    let stopping = false;
    for (let i = 0; i < workers; i++) cluster.fork();
    cluster.on("exit", (worker, code, signal) => {
      if (stopping) return;
      log({ level: "error", msg: "oidc-gateway worker exited, restarting", worker: worker.id, code, signal });
      setTimeout(() => cluster.fork(), 1000);
    });
    const stop = () => {
      stopping = true;
      for (const w of Object.values(cluster.workers ?? {})) w?.kill();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    log({ level: "info", msg: "oidc-gateway primary started", workers });
    return;
  }
  // Metrics need one process per port: with GATEWAY_WORKERS > 1 they stay off (in production run
  // more gateway containers with one worker each).
  const metricsPort = env.METRICS_PORT ? Number(env.METRICS_PORT) : undefined;
  if (metricsPort !== undefined && workers === 1) {
    config.metrics = createMetrics({ service: "oidc-gateway" });
    registerProcessMetrics(config.metrics);
    startMetricsServer(config.metrics, metricsPort);
    log({ level: "info", msg: "metrics listening", port: metricsPort });
  } else if (metricsPort !== undefined) {
    log({ level: "warn", msg: "METRICS_PORT ignored: metrics need GATEWAY_WORKERS=1", workers });
  }
  createGateway(config).listen(port, host, () => {
    const worker = cluster.isWorker ? cluster.worker.id : undefined;
    log({ level: "info", msg: "oidc-gateway listening", host, port, upstream: config.upstreamUrl, worker });
  });
}
