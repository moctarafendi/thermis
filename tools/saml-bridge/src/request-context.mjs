// X-Request-Id, the same rules as packages/server-kit/src/request-context.ts (a copy of
// tools/oidc-gateway/src/request-context.mjs): taken from the caller (the gateway forwards it) when safe,
// else created; returned in the response, written into every log line and sent with the OIDC calls.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export const REQUEST_ID_HEADER = "x-request-id";
const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;
const context = new AsyncLocalStorage();

export function requestIdFrom(incoming) {
  const value = Array.isArray(incoming) ? incoming[0] : incoming;
  return typeof value === "string" && SAFE_ID.test(value) ? value : randomUUID();
}

export const runWithRequestId = (requestId, fn) => context.run({ requestId }, fn);
export const currentRequestId = () => context.getStore()?.requestId;
