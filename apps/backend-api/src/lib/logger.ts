import { pino, type Logger } from "pino";
import { installCrashHandlers, logSettings, pinoOptions, type LogLevel } from "@thermis/server-kit";

/**
 * Structured JSON logger following the shared convention (packages/server-kit/src/logging.ts):
 * LOG_ENABLED, LOG_LEVEL, LOG_FORMAT; `time`, `level`, `service`, `msg` on every line. Secret-bearing
 * request fields are redacted at the logger level as a second line of defence.
 */
const SERVICE = "thermis-api";

/** Fixed level (CLI scripts, tests). "silent" turns logging off. */
export function createLogger(level: string, pretty = false): Logger {
  return pino(
    pinoOptions(SERVICE, {
      enabled: level !== "silent",
      level: (level === "silent" ? "info" : level) as LogLevel,
      format: pretty ? "pretty" : "json",
    }),
  );
}

/** The server's logger, configured from the environment; also logs crashes nothing else caught. */
export function createServiceLogger(env: Record<string, string | undefined> = process.env, prettyByDefault = false): Logger {
  const logger = pino(pinoOptions(SERVICE, logSettings(env, prettyByDefault)));
  installCrashHandlers(logger);
  return logger;
}
