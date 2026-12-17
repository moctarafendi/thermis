// Request id across Thermis services. Every service takes `X-Request-Id` from the caller when it looks
// safe (else makes one), returns it in the response, writes it into its log lines and sends it with
// the calls it makes to other services (serviceFetch). One sign-in can then be followed in Loki from the
// gateway through the login app and the API with a single id: {service=~".+"} |= "<id>".
// (The gateway and the SAML bridge, which have no build step, implement the same rules in .mjs.)
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export const REQUEST_ID_HEADER = "x-request-id";
const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;
const context = new AsyncLocalStorage<{ requestId: string }>();

/** `incoming` when it is a safe id (8-64 of A-Z a-z 0-9 . _ -), otherwise a new UUID. */
export function requestIdFrom(incoming: unknown): string {
  const value = Array.isArray(incoming) ? incoming[0] : incoming;
  return typeof value === "string" && SAFE_ID.test(value) ? value : randomUUID();
}

/** Runs `fn` with `requestId` as the current request id. */
export function runWithRequestId<T>(requestId: string, fn: () => T): T {
  return context.run({ requestId }, fn);
}

/** The id of the request being handled, if any. */
export function currentRequestId(): string | undefined {
  return context.getStore()?.requestId;
}

interface MinimalRequest {
  headers: Record<string, string | string[] | undefined>;
  id?: unknown;
}
interface MinimalResponse {
  setHeader(name: string, value: string): unknown;
}

/**
 * Middleware (Express signature): sets `req.id`, the `X-Request-Id` response header and the request
 * context for everything that runs after it. Install before the request logger.
 */
export function requestIdMiddleware() {
  return (req: MinimalRequest, res: MinimalResponse, next: () => void) => {
    const requestId = requestIdFrom(req.headers[REQUEST_ID_HEADER]);
    req.id = requestId;
    res.setHeader(REQUEST_ID_HEADER, requestId);
    runWithRequestId(requestId, next);
  };
}

/**
 * fetch for calls to Hydra and other Thermis services: gives up after `timeoutMs` (a hung upstream must
 * not hold a request forever) and sends the current request id.
 */
export function serviceFetch({
  timeoutMs = 10_000,
  fetchImpl = fetch,
}: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}): typeof fetch {
  return (input, init = {}) => {
    const headers = new Headers(init.headers);
    const requestId = currentRequestId();
    if (requestId && !headers.has(REQUEST_ID_HEADER)) headers.set(REQUEST_ID_HEADER, requestId);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetchImpl(input, { ...init, headers, signal });
  };
}
