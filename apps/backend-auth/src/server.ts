import { pino } from "pino";
import {
  createRateLimitStores,
  installCrashHandlers,
  logSettings,
  MetricsRegistry,
  pinoOptions,
  registerProcessMetrics,
  startMetricsServer,
} from "@thermis/server-kit";
import { createAuthApp } from "./app.js";
import { loadEnv } from "./env.js";
import { hydraAdmin } from "./infrastructure/hydra-admin.js";
import { InternalApi } from "./infrastructure/internal-api.js";

const env = loadEnv();
// Shared convention (packages/server-kit/src/logging.ts): LOG_ENABLED, LOG_LEVEL, LOG_FORMAT.
const logger = pino(pinoOptions("thermis-auth", logSettings(process.env, env.NODE_ENV === "development")));
installCrashHandlers(logger);
const metrics = new MetricsRegistry({ service: "thermis-auth" });
registerProcessMetrics(metrics);
const authEvents = metrics.counter("thermis_auth_events_total", "Sign-in, consent and logout events (LOGIN_SUCCESS, LOGIN_FAILURE, ...).");
const api = new InternalApi(
  env.INTERNAL_API_URL,
  env.INTERNAL_SERVICE_TOKEN,
  (type) => authEvents.inc({ type }),
  env.INTERNAL_API_TIMEOUT_MS,
);
const rateLimits = createRateLimitStores({
  url: env.RATE_LIMIT_STORE_URL,
  service: "auth",
  onError: (err) => logger.warn({ err: err.message }, "rate-limit store unavailable: limits are not enforced until it is back"),
});
logger.info({ mode: rateLimits.mode }, "rate-limit counters");
const app = createAuthApp({ env, logger, hydra: hydraAdmin(env.HYDRA_ADMIN_URL, env.HYDRA_TIMEOUT_MS), api, metrics, rateLimits });
const server = app.listen(env.PORT, env.HOST, () => logger.info({ port: env.PORT }, "login & consent app listening"));
const metricsServer = startMetricsServer(metrics, env.METRICS_PORT);
if (metricsServer) logger.info({ port: env.METRICS_PORT }, "metrics listening");
const stop = () => {
  metricsServer?.close();
  void rateLimits.close();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
