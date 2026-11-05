import { pino, type Logger } from "pino";

/**
 * Structured JSON logger. Secret-bearing request fields are redacted at the logger
 * level as a second line of defence; application code must never log secrets anyway.
 */
export function createLogger(level: string, pretty = false): Logger {
  return pino({
    level,
    base: { service: "thermis-api" },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers[\"x-csrf-token\"]",
        "req.headers[\"x-thermis-hook-key\"]",
        "res.headers[\"set-cookie\"]",
        "*.client_secret",
        "*.clientSecret",
        "*.password",
        "*.token",
        "*.access_token",
        "*.refresh_token",
        "*.id_token",
      ],
      censor: "[REDACTED]",
    },
    ...(pretty ? { transport: { target: "pino-pretty", options: { singleLine: true } } } : {}),
  });
}
