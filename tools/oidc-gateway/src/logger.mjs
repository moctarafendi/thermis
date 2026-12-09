// Structured JSON logging to stdout (one line per event), the same shape as the other Thermis services,
// so a log shipper (Grafana Alloy/Promtail -> Loki) can collect it without code changes.
//
//   LOG_ENABLED=false            turns logging off
//   LOG_LEVEL=error|warn|info|debug|trace (default info)   lowest level that is written

import { currentRequestId } from "./request-context.mjs";

export const LEVELS = Object.freeze({ trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 });

/**
 * Returns `log(entry)`; `entry.level` is one of LEVELS (default "info"). Entries below `level` are
 * dropped; `time` and `service` are added. `write` defaults to console.log.
 */
export function createLog({ enabled = true, level = "info", service = "oidc-gateway", write = (line) => console.log(line) } = {}) {
  if (!enabled) return () => {};
  const min = LEVELS[level] ?? LEVELS.info;
  return (entry) => {
    const lvl = entry.level ?? "info";
    if ((LEVELS[lvl] ?? LEVELS.info) < min) return;
    const requestId = currentRequestId(); // the X-Request-Id of the request being handled, if any
    write(JSON.stringify({ time: new Date().toISOString(), service, ...(requestId ? { requestId } : {}), ...entry, level: lvl }));
  };
}

/** LOG_ENABLED / LOG_LEVEL from the environment. */
export const logOptionsFromEnv = (env = process.env) => ({
  enabled: !/^(false|0|off|no)$/i.test(String(env.LOG_ENABLED ?? "true")),
  level: Object.hasOwn(LEVELS, String(env.LOG_LEVEL ?? "").toLowerCase()) ? String(env.LOG_LEVEL).toLowerCase() : "info",
});
