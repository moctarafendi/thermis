// Thermis SAML bridge: SAML 2.0 IdP for SAML-only service providers, backed by Thermis OIDC.
// Served under /saml on the issuer host (the gateway or the ingress forwards /saml/* here):
//
//   GET       /saml/metadata          IdP metadata (entityID = <SAML_PUBLIC_URL>/saml/metadata)
//   GET|POST  /saml/sso               AuthnRequest (HTTP-Redirect or HTTP-POST binding)
//   GET       /saml/oidc-callback     redirect_uri of the SAML applications' OAuth clients
//   GET       /saml/jwks              the bridge's client-authentication key (private_key_jwt)
//   GET       /health/live, /health/ready   (not routed publicly)
//
// Service providers are the SAML applications registered in the Thermis portal, read from the
// internal API. Environment (see README.md): SAML_PUBLIC_URL, OIDC_ISSUER, OIDC_INTERNAL_URL,
// THERMIS_INTERNAL_API_URL, INTERNAL_SERVICE_TOKEN, SAML_SIGNING_KEY[_FILE], SAML_SIGNING_CERT[_FILE],
// OIDC_CLIENT_KEY[_FILE], SAML_TRANSACTION_SECRET, PORT (4600), LOG_ENABLED, LOG_LEVEL.
import { pathToFileURL } from "node:url";
import { configFromEnv } from "./src/config.mjs";
import { createLog, logOptionsFromEnv } from "./src/logger.mjs";
import { createSpRegistry, internalApiSource } from "./src/sp-registry.mjs";
import { createBridge } from "./src/bridge.mjs";
import { createMetrics, registerProcessMetrics, startMetricsServer } from "./src/metrics.mjs";

export { configFromEnv } from "./src/config.mjs";
export { createSpRegistry, internalApiSource, buildServiceProvider } from "./src/sp-registry.mjs";
export { createBridge } from "./src/bridge.mjs";

export function start(env = process.env) {
  const log = createLog(logOptionsFromEnv(env));
  // samlify writes some notices with console.warn; keep every log line JSON (Loki/Grafana).
  console.warn = (...args) => log({ level: "debug", msg: "library notice", detail: args.map(String).join(" ").slice(0, 500) });
  process.on("uncaughtException", (err) => {
    log({ level: "fatal", msg: "uncaught exception", error: err.message, stack: err.stack });
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    log({ level: "error", msg: "unhandled promise rejection", error: reason instanceof Error ? reason.message : String(reason) });
  });
  let config;
  try {
    config = configFromEnv(env);
  } catch (err) {
    log({ level: "fatal", msg: "invalid configuration", error: err.message });
    process.exit(1);
  }
  const sps = createSpRegistry({
    fetchList: internalApiSource({ baseUrl: config.internalApiUrl, serviceToken: config.serviceToken }),
    refreshMs: config.spRefreshMs,
    log,
  });
  const metricsPort = env.METRICS_PORT ? Number(env.METRICS_PORT) : undefined;
  const metrics = metricsPort !== undefined ? createMetrics({ service: "saml-bridge" }) : null;
  if (metrics) {
    registerProcessMetrics(metrics);
    startMetricsServer(metrics, metricsPort);
    log({ level: "info", msg: "metrics listening", port: metricsPort });
  }
  const { server, entityID } = createBridge(config, sps, { log, metrics });
  server.listen(config.port, config.host, () => {
    log({ level: "info", msg: "saml-bridge listening", port: config.port, entityID });
    void sps.ready();
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) start();
