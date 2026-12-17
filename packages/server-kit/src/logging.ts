// One logging convention for every Thermis Node service (the OIDC gateway, which has no
// dependencies, implements the same rules in tools/oidc-gateway/src/logger.mjs):
//
//   LOG_ENABLED=false                       turns logging off
//   LOG_LEVEL=error|warn|info|debug|trace   lowest level written (default info)
//   LOG_FORMAT=json|pretty                  json (default, one line per event) or human readable
//
// Every event is one JSON line on stdout with `time` (ISO), `level` (text), `service` and `msg`, so a
// log shipper (Grafana Alloy / Promtail -> Loki) can collect and label it without code changes.

import { currentRequestId } from "./request-context";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogSettings {
  enabled: boolean;
  level: LogLevel;
  format: "json" | "pretty";
}

const isLevel = (v: string): v is LogLevel => (LOG_LEVELS as readonly string[]).includes(v);

/** Reads LOG_ENABLED / LOG_LEVEL / LOG_FORMAT; `prettyByDefault` (development) picks the default format. */
export function logSettings(env: Record<string, string | undefined> = process.env, prettyByDefault = false): LogSettings {
  const level = String(env.LOG_LEVEL ?? "").toLowerCase();
  const format = String(env.LOG_FORMAT ?? "").toLowerCase();
  return {
    // LOG_LEVEL=silent (older setting) also turns logging off.
    enabled: !/^(false|0|off|no)$/i.test(String(env.LOG_ENABLED ?? "true")) && level !== "silent",
    level: isLevel(level) ? level : "info",
    format: format === "pretty" || format === "json" ? format : prettyByDefault ? "pretty" : "json",
  };
}

/** Secret-bearing fields redacted by every service (application code must never log secrets anyway). */
export const REDACTED_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-csrf-token"]',
  'req.headers["x-thermis-hook-key"]',
  'res.headers["set-cookie"]',
  "*.client_secret",
  "*.clientSecret",
  "*.password",
  "*.token",
  "*.access_token",
  "*.refresh_token",
  "*.id_token",
];

/**
 * The package pino loads (by name, in a worker thread) for LOG_FORMAT=pretty. No bundler or type check
 * sees it, so every service that uses `pinoOptions` must list it in its production `dependencies`: the
 * Docker images install only those (each service has a test for this).
 */
export const PRETTY_LOG_TRANSPORT = "pino-pretty";

/**
 * Options for `pino(...)` (kept free of a pino dependency): the level as text, ISO time, the service
 * name, redaction, and the pretty transport when asked for.
 */
export function pinoOptions(service: string, settings: LogSettings, redact: string[] = REDACTED_PATHS) {
  return {
    level: settings.enabled ? settings.level : "silent",
    base: { service },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    formatters: { level: (label: string) => ({ level: label }) },
    redact: { paths: redact, censor: "[REDACTED]" },
    // Every line written while a request is handled carries its X-Request-Id (request-context.ts).
    mixin: () => {
      const requestId = currentRequestId();
      return requestId ? { requestId } : {};
    },
    ...(settings.format === "pretty" ? { transport: { target: PRETTY_LOG_TRANSPORT, options: { singleLine: true } } } : {}),
  };
}

interface CrashLogger {
  fatal(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/**
 * Logs what nothing else caught: an uncaught exception (fatal, then the process exits so the
 * orchestrator restarts it) and an unhandled promise rejection (error, the process keeps running).
 */
export function installCrashHandlers(logger: CrashLogger, exit: (code: number) => void = (code) => process.exit(code)): void {
  process.on("uncaughtException", (err) => {
    logger.fatal({ err }, "uncaught exception");
    exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason instanceof Error ? reason : new Error(String(reason)) }, "unhandled promise rejection");
  });
}
