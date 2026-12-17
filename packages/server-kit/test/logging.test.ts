import { describe, expect, it } from "vitest";
import { logSettings, pinoOptions } from "../src/logging";

describe("logging convention", () => {
  it("reads LOG_ENABLED, LOG_LEVEL and LOG_FORMAT", () => {
    expect(logSettings({})).toEqual({ enabled: true, level: "info", format: "json" });
    expect(logSettings({}, true)).toEqual({ enabled: true, level: "info", format: "pretty" });
    expect(logSettings({ LOG_ENABLED: "false", LOG_LEVEL: "ERROR", LOG_FORMAT: "json" }, true)).toEqual({
      enabled: false,
      level: "error",
      format: "json",
    });
    expect(logSettings({ LOG_LEVEL: "silent" }).enabled).toBe(false);
    expect(logSettings({ LOG_LEVEL: "verbose" }).level).toBe("info");
  });

  it("builds pino options with the service, text levels and ISO time", () => {
    const o = pinoOptions("svc", { enabled: true, level: "warn", format: "json" });
    expect(o.level).toBe("warn");
    expect(o.base).toEqual({ service: "svc" });
    expect(o.formatters.level("error")).toEqual({ level: "error" });
    expect(o.timestamp()).toMatch(/^,"time":"\d{4}-\d\d-\d\dT/);
    expect("transport" in o).toBe(false);
    expect(pinoOptions("svc", { enabled: false, level: "warn", format: "pretty" }).level).toBe("silent");
    expect("transport" in pinoOptions("svc", { enabled: true, level: "info", format: "pretty" })).toBe(true);
  });
});

describe("request id in log lines", () => {
  it("pino lines written inside a request carry its id", async () => {
    const { pino } = await import("pino");
    const { pinoOptions, logSettings } = await import("../src/logging");
    const { runWithRequestId } = await import("../src/request-context");
    const lines: string[] = [];
    const opts = pinoOptions("t", logSettings({ LOG_FORMAT: "json" }));
    const logger = pino(opts, { write: (l: string) => void lines.push(l) });
    runWithRequestId("req-id-12345", () => logger.info("inside"));
    logger.info("outside");
    expect(JSON.parse(lines[0]!).requestId).toBe("req-id-12345");
    expect(JSON.parse(lines[1]!).requestId).toBeUndefined();
  });
});
