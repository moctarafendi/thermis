import { loadEnv } from "./config/env.js";
import type { AppContext } from "./context.js";
import { createApiApp, createInternalApp } from "./app.js";
import { HydraAdmin } from "./hydra/hydra-admin.js";
import {
  createRateLimitStores,
  createTokenCacheRevocations,
  MetricsRegistry,
  proxySettings,
  registerProcessMetrics,
  setOutboundTrace,
  startMetricsServer,
} from "@thermis/server-kit";
import { createServiceLogger } from "./lib/logger.js";
import { outlastClientKeepAlive } from "./lib/keep-alive.js";
import { createPrisma } from "./lib/prisma.js";
import { TokenIssuanceBuffer } from "./infrastructure/persistence/token-issuance-buffer.js";
import { createDataRetentionService, createReconciliationService } from "./composition-root.js";
import { AesGcmVault } from "./security/vault.js";

const env = loadEnv();
const logger = createServiceLogger(process.env, env.NODE_ENV === "development");

// Every outbound request (discovery, JWKS, token endpoint probes, directory lookups): host, path, direct or via proxy, status, time.
setOutboundTrace((e) =>
  e.error ? logger.warn({ outbound: e }, "outbound request failed") : logger.info({ outbound: e }, "outbound request"),
);
try {
  const proxy = proxySettings();
  logger.info(
    proxy ? { proxy: new URL(proxy.uri).host, noProxy: proxy.noProxy, allowedHosts: proxy.allowedHosts } : { proxy: null },
    "outbound proxy configuration",
  );
} catch (err) {
  logger.error({ err: (err as Error).message }, "invalid outbound proxy configuration");
}
const db = createPrisma(env.DATABASE_URL, {
  poolMax: env.DATABASE_POOL_MAX,
  connectTimeoutMs: env.DATABASE_CONNECT_TIMEOUT_MS,
  statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
});
const ctx: AppContext = {
  env,
  logger,
  db,
  hydra: new HydraAdmin(env.HYDRA_ADMIN_URL, env.HYDRA_PUBLIC_URL, env.HYDRA_TIMEOUT_MS),
  vault: new AesGcmVault(env.THERMIS_ENCRYPTION_KEYS),
  tokenStats: new TokenIssuanceBuffer(db, logger).start(),
  metrics: new MetricsRegistry({ service: "thermis-api" }),
  rateLimits: createRateLimitStores({
    url: env.RATE_LIMIT_STORE_URL,
    service: "api",
    onError: (err) => logger.warn({ err: err.message }, "rate-limit store unavailable: limits are not enforced until it is back"),
  }),
  tokenCacheRevocations: createTokenCacheRevocations({
    url: env.TOKEN_CACHE_STORE_URL,
    keySecret: env.TOKEN_CACHE_KEY_SECRET,
    onError: (err, { kind }) =>
      logger.warn(
        { err: err.message, target: kind === "s" ? "subject" : "client" },
        "token cache revocation marker not written: the gateway may serve cached answers until its cache TTL",
      ),
  }),
};
logger.info({ mode: ctx.rateLimits!.mode }, "rate-limit counters");
logger.info({ mode: ctx.tokenCacheRevocations!.mode }, "gateway token cache revocation markers");
registerProcessMetrics(ctx.metrics!);
const metricsServer = startMetricsServer(ctx.metrics!, env.METRICS_PORT);
if (metricsServer) logger.info({ port: env.METRICS_PORT }, "metrics listening");

const api = createApiApp(ctx).listen(env.PORT, env.HOST, () => logger.info({ port: env.PORT, host: env.HOST }, "management API listening"));
// Hydra's token hook client keeps idle connections for 90 s: outlast it (lib/keep-alive.ts).
const internal = outlastClientKeepAlive(
  createInternalApp(ctx).listen(env.INTERNAL_PORT, env.INTERNAL_HOST, () =>
    logger.info({ port: env.INTERNAL_PORT, host: env.INTERNAL_HOST }, "internal API listening"),
  ),
);

// Continuous drift detection (report only; repairs are explicit admin actions).
const reconciliation = createReconciliationService(ctx);
const timer = setInterval(() => {
  reconciliation.run(null).catch((err) => logger.warn({ err: (err as Error).message }, "scheduled reconciliation failed"));
}, env.RECONCILIATION_INTERVAL_MINUTES * 60_000);
timer.unref();

// Data retention: first run 10 minutes after start (not during a restart's busy minute), then daily.
const retention = env.DATA_RETENTION_ENABLED ? createDataRetentionService(ctx) : null;
const retentionAbort = new AbortController();
const retentionLastSuccess = ctx.metrics!.gauge(
  "thermis_retention_last_success_timestamp_seconds",
  "Time the data-retention job last finished without a failed table (the API start time before the first run).",
);
let retentionRun: Promise<void> = Promise.resolve();
let retentionTimer: NodeJS.Timeout | undefined;
function runRetention() {
  retentionRun = retention!
    .run(new Date(), retentionAbort.signal)
    .then((report) => {
      if (!report) return;
      const failed = Object.keys(report.failed).length > 0;
      if (!failed) retentionLastSuccess.set(Date.now() / 1000);
      const log = { deleted: report.deleted, incomplete: report.incomplete, failed: report.failed, auditError: report.auditError };
      if (failed || report.auditError) logger.warn(log, "data retention finished with errors");
      else logger.info(log, "data retention finished");
    })
    .catch((err) => logger.warn({ err: (err as Error).message }, "data retention failed"));
}
if (retention) {
  logger.info({ shortDays: env.DATA_RETENTION_SHORT_DAYS, longDays: env.DATA_RETENTION_LONG_DAYS }, "data retention enabled");
  retentionLastSuccess.set(Date.now() / 1000);
  retentionTimer = setTimeout(() => {
    runRetention();
    retentionTimer = setInterval(runRetention, 24 * 60 * 60_000).unref();
  }, 10 * 60_000).unref();
} else {
  logger.warn("data retention disabled (DATA_RETENTION_ENABLED=false): old rows are kept indefinitely");
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "shutting down");
  clearInterval(timer);
  clearTimeout(retentionTimer); // also clears the interval (same timer ids in Node)
  retentionAbort.abort(); // stops after the batch in progress
  await Promise.all([new Promise((r) => api.close(r)), new Promise((r) => internal.close(r))]);
  metricsServer?.close();
  await ctx.rateLimits?.close();
  await ctx.tokenCacheRevocations?.close();
  await ctx.tokenStats?.stop(); // write the last few seconds of token statistics
  await retentionRun;
  await ctx.db.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
