import { afterEach, describe, expect, it, vi } from "vitest";
import { errorLogLine, onRequestError } from "./instrumentation";

const request = {
  path: "/applications/123?secret=abc",
  method: "POST",
  headers: { "x-request-id": "trace-portal-01", cookie: "session=very-secret" },
};
const context = {
  routerKind: "App Router",
  routePath: "/applications/[id]",
  routeType: "action",
  renderSource: "server-rendering",
  revalidateReason: undefined,
  renderType: "dynamic",
} as const;

describe("portal error logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("writes one JSON line in the Thermis log shape, without headers or query", () => {
    const err = Object.assign(new Error("db down"), { digest: "123456" });
    const line = errorLogLine(err, request, context, new Date("2026-12-09T10:00:00Z"));
    const parsed = JSON.parse(line);
    expect(parsed).toMatchObject({
      time: "2026-12-09T10:00:00.000Z",
      level: "error",
      service: "thermis-portal",
      requestId: "trace-portal-01",
      msg: "unhandled error in portal",
      err: { type: "Error", message: "db down", digest: "123456" },
      method: "POST",
      path: "/applications/123",
      routePath: "/applications/[id]",
      routeType: "action",
    });
    expect(parsed.err.stack).toContain("db down");
    expect(line).not.toContain("very-secret");
    expect(line).not.toContain("secret=abc");
  });

  it("handles a thrown non-Error value", () => {
    const parsed = JSON.parse(errorLogLine("boom", { ...request, headers: {} }, context));
    expect(parsed.err).toMatchObject({ type: "Error", message: "boom" });
    expect(parsed.requestId).toBeUndefined();
  });

  it("writes to stdout, and nothing when LOG_ENABLED=false", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await onRequestError(new Error("x"), request, context);
    expect(write).toHaveBeenCalledTimes(1);
    vi.stubEnv("LOG_ENABLED", "false");
    await onRequestError(new Error("x"), request, context);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
