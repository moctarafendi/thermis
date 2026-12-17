// Small HTTP helpers: JSON responses, bounded body reading, forwarded headers, buffered fetch.
import { DEFAULT_UPSTREAM_TIMEOUT_MS, HOP_BY_HOP, MAX_BODY_BYTES } from "./constants.mjs";
import { currentRequestId, REQUEST_ID_HEADER } from "./request-context.mjs";

export const json = (res, status, body, extra = {}) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    pragma: "no-cache",
    ...extra,
  });
  res.end(payload);
};

/** The "upstream busy" answer of the concurrency limiter. */
export const busy = (res) =>
  json(res, 503, { error: "temporarily_unavailable", error_description: "Upstream busy, retry shortly" }, { "retry-after": "1" });

/** Reads the whole request body (at most MAX_BODY_BYTES; larger rejects with status 413). */
export const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return; // keep draining so the 413 can still be delivered
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

export const forwardHeaders = (req) => {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(name)) headers[name] = value;
  }
  const remote = req.socket.remoteAddress ?? "";
  headers["x-forwarded-for"] = [req.headers["x-forwarded-for"], remote].filter(Boolean).join(", ");
  headers["x-forwarded-proto"] ??= "http";
  headers["x-forwarded-host"] ??= req.headers.host ?? "";
  return headers;
};

/** Collects a full upstream response (used for small JSON documents). */
export const fetchBuffered = async (url, init = {}, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS) => {
  const headers = new Headers(init.headers);
  const requestId = currentRequestId();
  if (requestId && !headers.has(REQUEST_ID_HEADER)) headers.set(REQUEST_ID_HEADER, requestId);
  const res = await fetch(url, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
};

export const trunc = (v) => String(v ?? "").slice(0, 200);
