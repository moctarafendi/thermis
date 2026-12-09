// Global server-side error logging for the portal (Next.js instrumentation hook).
//
// Every error Next.js catches on the server (Server Components, Route Handlers, Server Actions,
// proxy) is written as one JSON line on stdout, in the same shape as the other Thermis services
// (`time`, `level`, `service`, `msg`, `err`, `requestId`). The log shipper (Alloy -> Loki) picks it
// up, so `{service="thermis-portal", level="error"}` finds it in Grafana. LOG_ENABLED=false turns it
// off, like everywhere else.
import type { Instrumentation } from "next";

type RequestInfo = Parameters<Instrumentation.onRequestError>[1];
type ContextInfo = Parameters<Instrumentation.onRequestError>[2];

const header = (headers: RequestInfo["headers"], name: string): string | undefined => {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/** Builds the log line; headers (cookies, tokens) and the query string are never logged. */
export function errorLogLine(err: unknown, request: RequestInfo, context: ContextInfo, now = new Date()): string {
  const e = err instanceof Error ? err : new Error(String(err));
  const digest = typeof err === "object" && err !== null && "digest" in err ? String((err as { digest: unknown }).digest) : undefined;
  const requestId = header(request.headers, "x-request-id");
  return JSON.stringify({
    time: now.toISOString(),
    level: "error",
    service: "thermis-portal",
    ...(requestId ? { requestId } : {}),
    msg: "unhandled error in portal",
    err: { type: e.name, message: e.message, stack: e.stack, ...(digest ? { digest } : {}) },
    method: request.method,
    path: request.path.split("?")[0],
    routePath: context.routePath,
    routeType: context.routeType,
  });
}

export const onRequestError: Instrumentation.onRequestError = (err, request, context) => {
  if (/^(false|0|off|no)$/i.test(process.env.LOG_ENABLED ?? "true")) return;
  process.stdout.write(errorLogLine(err, request, context) + "\n");
};
