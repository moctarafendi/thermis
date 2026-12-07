// Thermis OIDC gateway.
//
// A small reverse proxy in front of Ory Hydra's *public* port. Hydra's endpoint paths are
// compiled into its binary and cannot be configured, so this gateway exposes the path layout
// that existing clients (migrated from Duende IdentityServer) already use:
//
//   /connect/authorize                         -> /oauth2/auth
//   /connect/token                             -> /oauth2/token
//   /connect/userinfo                          -> /userinfo
//   /.well-known/openid-configuration/jwks     -> /.well-known/jwks.json
//   /connect/endsession                        -> /oauth2/sessions/logout
//   /connect/revocation                        -> /oauth2/revoke
//   /connect/introspect                        -> handled here (Hydra only has it on the admin API)
//
// Everything else (including the native Hydra paths) is passed through unchanged, so existing
// Hydra-based flows keep working. The discovery document is rewritten so clients that use
// discovery pick up the new paths automatically. The Hydra admin API is never proxied.
//
// state: Duende accepts an authorize request without `state` (optional in RFC 6749), Hydra rejects
// a `state` shorter than 8 characters with invalid_state and offers no setting for it. So that such
// clients keep working unchanged, the gateway pads a missing/short `state` before handing the
// request to Hydra and takes the padding off again in the redirect back to the client: the client
// gets exactly the `state` it sent (or none). `state` the client sent with >= 8 characters is
// never touched. Disable with STATE_PADDING=false.
//
// CORS: browser apps (SPAs) are allowed when their origin is listed in the "Allowed CORS origins"
// of a registered client (Hydra admin API, cached for CORS_CACHE_SECONDS) or in the static
// CORS_ALLOWED_ORIGINS list. Registering an application in the Thermis portal is therefore enough;
// hydra.yml does not have to be edited per application. Credentials (cookies) are never allowed.
//
// Token endpoint (/connect/token and the native /oauth2/token): the Origin is validated PER CLIENT.
// An actual token request that carries an Origin is only forwarded to Hydra when that Origin is
// listed in the `allowed_cors_origins` of the client the request identifies (Basic auth username or
// `client_id` form field). The merged all-clients list is never used to authorise a token request.
// The OPTIONS preflight cannot name a client, so it only checks that *some* client registered the
// origin; a successful preflight authorises nothing. Client authentication stays in Hydra.
//
// UserInfo shape (optional): Hydra's /userinfo adds `aud`, `iat`, `iss` and `rat` to the claims, which
// Duende's does not. USERINFO_OMIT_CLAIMS (comma separated, default empty = unchanged) removes the
// listed claims from a JSON userinfo response. `sub` can never be removed.
//
// End session without id_token_hint (/connect/endsession only): Duende IdentityServer signs the user
// out when id_token_hint is missing or blank and silently ignores post_logout_redirect_uri and state
// (it cannot validate them without a client). Hydra instead rejects such a request with
// invalid_request. To keep Duende behaviour, the gateway drops id_token_hint, post_logout_redirect_uri
// and state (query and form body) when every id_token_hint value is missing or blank, so Hydra runs a
// plain logout and ends on its post-logout page. A non-blank hint is never touched. Hydra's native
// /oauth2/sessions/logout path keeps Hydra's own behaviour.
//
// Caching (performance): the rewritten discovery document is kept for DISCOVERY_CACHE_SECONDS
// (default 60, same as its Cache-Control), so Hydra is not asked on every discovery request; a stale
// copy is served when Hydra cannot be reached. An ACTIVE introspection caller is remembered for
// INTROSPECT_CALLER_CACHE_SECONDS (default 30, never past the token's own `exp`), which halves the
// Hydra admin calls per introspection. Inactive callers are never cached. 0 disables either cache.
// The JWKS (/.well-known/openid-configuration/jwks and the native /.well-known/jwks.json) is kept
// for JWKS_CACHE_SECONDS (default 30): it is the most frequent request in load tests and changes only
// when a signing key is rotated. After a rotation, the new key appears here at most that many seconds
// later, so keep the value short (Hydra signs with a new key right away). 0 disables it.
//
// Upstream concurrency: UPSTREAM_MAX_INFLIGHT (default 0 = unlimited) caps the requests one worker
// has open to Hydra at the same time (proxied requests and admin introspection). Further requests wait
// up to UPSTREAM_QUEUE_TIMEOUT_MS (default 5000) for a slot, then get 503 temporarily_unavailable with
// Retry-After. Hydra holds a database connection per request (sometimes two), so keep
// UPSTREAM_MAX_INFLIGHT x workers x gateway replicas below Hydra's DSN max_conns x Hydra replicas;
// otherwise Hydra's pool can run dry and every request times out (seen in load tests).
//
// Processes: GATEWAY_WORKERS (default 1) starts that many worker processes sharing the port
// ("auto" = one per CPU). One Node process tops out at one CPU core; this gateway reached that limit
// first in load tests. Caches are per worker. In Kubernetes, prefer more pods over more workers.
//
// No dependencies; Node >= 22.
import { createHash, randomBytes } from "node:crypto";
import cluster from "node:cluster";
import http from "node:http";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";

export const ROUTES = Object.freeze({
  "/connect/authorize": "/oauth2/auth",
  "/connect/token": "/oauth2/token",
  "/connect/userinfo": "/userinfo",
  "/.well-known/openid-configuration/jwks": "/.well-known/jwks.json",
  "/connect/endsession": "/oauth2/sessions/logout",
  "/connect/revocation": "/oauth2/revoke",
});

// Both the Duende-style path and Hydra's native path reach the same Hydra token endpoint.
const TOKEN_PATHS = new Set(["/connect/token", "/oauth2/token"]);
const MAX_CLIENT_ID_LENGTH = 255;
const USERINFO_PATHS = new Set(["/connect/userinfo", "/userinfo"]);
const USERINFO_MAX_BYTES = 256 * 1024;

// Hydra (Fosite) minimum length of the `state` parameter.
const MIN_STATE_LENGTH = 8;
// Marks the padding appended to a short/missing state; unlikely to occur in a real state value.
const STATE_PAD_SEP = ".thermis-pad.";
const AUTHORIZE_PATHS = new Set(["/connect/authorize", "/oauth2/auth"]);

/** Query string of an authorize request with a missing/short `state` padded up to Hydra's minimum. */
export const padState = (search) => {
  const params = new URLSearchParams(search);
  const state = params.get("state") ?? "";
  if (state.length >= MIN_STATE_LENGTH) return search;
  params.set("state", `${state}${STATE_PAD_SEP}${randomBytes(8).toString("hex")}`);
  return `?${params.toString()}`;
};

const unpad = (value) => {
  const i = value.indexOf(STATE_PAD_SEP);
  return i === -1 ? null : value.slice(0, i);
};

/** Removes the padding from the `state` of a redirect Location (query and fragment). */
export const restoreState = (location) => {
  if (typeof location !== "string" || !location.includes(STATE_PAD_SEP)) return location;
  let url;
  try {
    url = new URL(location);
  } catch {
    return location; // relative redirect (e.g. to the login app): carries no client state
  }
  const fix = (raw) => {
    const params = new URLSearchParams(raw);
    const original = unpad(params.get("state") ?? "");
    if (original === null) return null;
    if (original === "") params.delete("state");
    else params.set("state", original);
    return params.toString();
  };
  const q = fix(url.search);
  if (q !== null) url.search = q;
  const h = fix(url.hash.replace(/^#/, ""));
  if (h !== null) url.hash = h;
  return url.href;
};

const ENDSESSION_PATH = "/connect/endsession";
// Parameters Duende ignores when the end-session request carries no usable id_token_hint.
const HINTLESS_LOGOUT_DROP = Object.freeze(["id_token_hint", "post_logout_redirect_uri", "state"]);

/**
 * True when an end-session request has no usable id_token_hint (missing, empty or whitespace only,
 * in the query and in the form body) but carries one of the parameters Hydra refuses without it.
 * `query` and `form` are URLSearchParams (form may be null).
 */
export const isHintlessLogout = (query, form = null) => {
  const lists = [query, form].filter(Boolean);
  const hints = lists.flatMap((p) => p.getAll("id_token_hint"));
  if (hints.some((h) => h.trim() !== "")) return false;
  return lists.some((p) => HINTLESS_LOGOUT_DROP.some((name) => p.has(name)));
};

/** Removes the parameters Duende ignores on a hintless logout. Returns the names that were present. */
export const stripHintlessLogout = (params) => {
  const dropped = HINTLESS_LOGOUT_DROP.filter((name) => params.has(name));
  for (const name of dropped) params.delete(name);
  return dropped;
};

const DISCOVERY_PATH = "/.well-known/openid-configuration";
const HYDRA_JWKS_PATH = "/.well-known/jwks.json";
const JWKS_PATHS = new Set(["/.well-known/openid-configuration/jwks", HYDRA_JWKS_PATH]);
const INTROSPECT_PATH = "/connect/introspect";
const MAX_BODY_BYTES = 16 * 1024;
const UPSTREAM_TIMEOUT_MS = 10_000;

// Hop-by-hop headers must not be forwarded (RFC 9110 §7.6.1).
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const json = (res, status, body, extra = {}) => {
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

const readBody = (req) =>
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

const forwardHeaders = (req) => {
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
const fetchBuffered = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
};

const CORS_RESPONSE_HEADERS = [
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
];

/**
 * Parses an origin (scheme, host, port) and returns its serialisation, or null when `value` is not
 * a plain http(s) origin: paths, queries, fragments, userinfo, whitespace and `null` are rejected.
 * With `canonical` (used for the request's Origin header) the value must also already be in
 * serialised form, which is all a browser ever sends. Registered values may carry a trailing slash
 * or an explicit default port, which are normalised.
 */
export const parseOrigin = (value, { canonical = false } = {}) => {
  if (typeof value !== "string" || value === "" || /\s/.test(value)) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password || u.search || u.hash || u.pathname !== "/") return null;
    if (/[?#]/.test(value)) return null;
    if (canonical && value.toLowerCase() !== u.origin) return null;
    return u.origin;
  } catch {
    return null;
  }
};

const normaliseOrigin = (o) => parseOrigin(o);

// application/x-www-form-urlencoded decoding of one value; null when malformed (RFC 6749 §2.3.1).
const formDecode = (raw) => {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return null;
  }
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Identifies the OAuth client of a token request, for CORS policy evaluation only. Hydra still
 * authenticates the client. Returns `{ ok: true, clientId }` or `{ ok: false, reason }`.
 *
 *  - client_secret_basic: username of the Basic header. Per RFC 6749 §2.3.1 the id and secret are
 *    form-urlencoded *before* base64, so the decoded string is split at the first colon (a colon
 *    inside an id is sent as %3A) and the id is then form-decoded.
 *  - client_secret_post / public clients: `client_id` in the form body.
 *  - Both present and different: rejected. Never logs or returns the secret.
 *  - Anything else (other auth schemes, malformed header, no id): rejected, so the caller fails closed.
 */
export const extractClientId = ({ authorization, contentType, body }) => {
  let basicId = null;
  if (authorization !== undefined && authorization !== "") {
    const m = /^basic[ \t]+(\S+)[ \t]*$/i.exec(String(authorization));
    if (!m) return { ok: false, reason: /^basic\b/i.test(String(authorization)) ? "malformed_basic" : "unsupported_auth" };
    if (m[1].length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(m[1])) return { ok: false, reason: "malformed_basic" };
    let decoded;
    try {
      decoded = utf8.decode(Buffer.from(m[1], "base64"));
    } catch {
      return { ok: false, reason: "malformed_basic" };
    }
    const colon = decoded.indexOf(":");
    if (colon < 1) return { ok: false, reason: "malformed_basic" };
    basicId = formDecode(decoded.slice(0, colon));
    if (!basicId) return { ok: false, reason: "malformed_basic" };
  }

  let bodyId = null;
  const type = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  if (type === "application/x-www-form-urlencoded") {
    const ids = [...new Set(new URLSearchParams(String(body ?? "")).getAll("client_id").filter(Boolean))];
    if (ids.length > 1) return { ok: false, reason: "duplicate_client_id" };
    bodyId = ids[0] ?? null;
  }

  if (basicId !== null && bodyId !== null && basicId !== bodyId) return { ok: false, reason: "conflicting_client_id" };
  const clientId = basicId ?? bodyId;
  if (!clientId || clientId.length > MAX_CLIENT_ID_LENGTH) return { ok: false, reason: "no_client_id" };
  return { ok: true, clientId };
};

/** Origins listed by registered clients (`allowed_cors_origins`), refreshed in the background. */
export function clientOrigins({ adminUrl, ttlMs = 30_000, log = () => {}, fetchImpl = fetch }) {
  let cache = { at: 0, origins: new Set() };
  let inflight = null;
  const load = async () => {
    const origins = new Set();
    let next = `${adminUrl}/admin/clients?page_size=500`;
    for (let page = 0; next && page < 50; page++) {
      const res = await fetchImpl(next, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
      if (res.status !== 200) throw new Error(`admin clients returned ${res.status}`);
      for (const c of await res.json()) for (const o of c.allowed_cors_origins ?? []) {
        const n = normaliseOrigin(o);
        if (n) origins.add(n);
      }
      // Hydra paginates with RFC 8288 Link headers (page_token).
      const link = res.headers.get("link") ?? "";
      const m = /<([^>]+)>;\s*rel="next"/.exec(link);
      next = m ? new URL(m[1], adminUrl).href : null;
    }
    return origins;
  };
  return async () => {
    if (Date.now() - cache.at < ttlMs) return cache.origins;
    inflight ??= load()
      .then((origins) => (cache = { at: Date.now(), origins }))
      .catch((err) => {
        // Keep serving the last known list; retry soon.
        log({ level: "warn", msg: "could not load client CORS origins", error: err.message });
        cache = { at: Date.now() - ttlMs + 5_000, origins: cache.origins };
      })
      .finally(() => (inflight = null));
    await inflight;
    return cache.origins;
  };
}

/**
 * Per-client `allowed_cors_origins`, looked up with GET /admin/clients/{id} and cached per client id
 * for `ttlMs` (config changes are picked up when the entry expires). Resolves to a Set of normalised
 * origins, or null when the client does not exist. A failed lookup throws and is never cached, and
 * an expired entry is never served as a fallback: callers fail closed.
 */
export function clientCorsOrigins({ adminUrl, ttlMs = 30_000, fetchImpl = fetch, now = Date.now, maxEntries = 1000 }) {
  const cache = new Map(); // clientId -> { at, origins: Set | null }
  const inflight = new Map();
  const load = async (clientId) => {
    const res = await fetchImpl(`${adminUrl}/admin/clients/${encodeURIComponent(clientId)}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error(`admin client lookup returned ${res.status}`);
    const client = await res.json();
    if (client?.client_id !== clientId) throw new Error("admin client lookup returned a different client");
    const origins = new Set();
    for (const o of Array.isArray(client.allowed_cors_origins) ? client.allowed_cors_origins : []) {
      const n = normaliseOrigin(o);
      if (n) origins.add(n);
    }
    return origins;
  };
  return async (clientId) => {
    const hit = cache.get(clientId);
    if (hit && now() - hit.at < ttlMs) return hit.origins;
    if (!inflight.has(clientId)) {
      inflight.set(
        clientId,
        load(clientId)
          .then((origins) => {
            cache.delete(clientId);
            cache.set(clientId, { at: now(), origins });
            if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
            return origins;
          })
          .finally(() => inflight.delete(clientId)),
      );
    }
    return inflight.get(clientId);
  };
}

/**
 * Concurrency limiter: at most `max` holders at a time, others wait in FIFO order for at most
 * `queueTimeoutMs`. acquire() resolves to a release function, or null when the wait timed out.
 * `max` <= 0 disables it (acquire always succeeds at once).
 */
export function createLimiter(max, queueTimeoutMs) {
  if (!(max > 0)) return { acquire: async () => () => {}, stats: () => ({ active: 0, waiting: 0 }) };
  let active = 0;
  const queue = [];
  const grant = () => {
    active++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      active--;
      const next = queue.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(grant());
      }
    };
  };
  return {
    acquire: () => {
      if (active < max) return Promise.resolve(grant());
      return new Promise((resolve) => {
        const entry = {
          resolve,
          timer: setTimeout(() => {
            const i = queue.indexOf(entry);
            if (i !== -1) queue.splice(i, 1);
            resolve(null);
          }, queueTimeoutMs),
        };
        queue.push(entry);
      });
    },
    stats: () => ({ active, waiting: queue.length }),
  };
}

const busyError = () => Object.assign(new Error("upstream busy"), { busy: true });

export function createGateway(config) {
  const upstream = new URL(config.upstreamUrl);
  const adminUrl = config.adminUrl.replace(/\/$/, "");
  const padStates = config.statePadding !== false;
  const requiredScope = config.introspectRequiredScope?.trim() || "";
  const discoveryCacheMs = config.discoveryCacheMs ?? 60_000;
  const callerCacheMs = config.introspectCallerCacheMs ?? 30_000;
  const jwksCacheMs = config.jwksCacheMs ?? 30_000;
  const limiter = createLimiter(config.upstreamMaxInflight ?? 0, config.upstreamQueueTimeoutMs ?? 5_000);
  // Rejections are logged at most every 5 s, with the count since the last line.
  let rejected = 0;
  let lastRejectLog = 0;
  const noteRejected = (what) => {
    rejected++;
    if (Date.now() - lastRejectLog < 5_000) return;
    log({ level: "warn", msg: "upstream busy: requests rejected", what, rejected, ...limiter.stats() });
    rejected = 0;
    lastRejectLog = Date.now();
  };
  const log = config.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const staticOrigins = new Set((config.corsAllowedOrigins ?? []).map(normaliseOrigin).filter(Boolean));
  const dynamicOrigins = config.dynamicCors === false ? async () => new Set() : clientOrigins({ adminUrl, ttlMs: config.corsCacheMs ?? 30_000, log });
  // Per-client policy for token requests. With CORS_FROM_CLIENTS=false there are no client policies,
  // so token requests keep the legacy behaviour (static list only, otherwise Hydra's own CORS).
  const perClientTokenCors = config.dynamicCors !== false;
  const userinfoOmit = new Set((config.userinfoOmitClaims ?? []).map((c) => String(c).trim()).filter((c) => c && c !== "sub"));
  const getClientAllowedCorsOrigins = clientCorsOrigins({ adminUrl, ttlMs: config.corsCacheMs ?? 30_000 });

  /**
   * GLOBAL check: the request's Origin when *any* client (or the static list) registered it, otherwise
   * null (Hydra's own CORS config then applies). Used for OPTIONS preflights and for endpoints other
   * than the token endpoint. It must never authorise an actual token request.
   */
  const allowedOrigin = async (req) => {
    const origin = parseOrigin(req.headers.origin, { canonical: true });
    if (!origin) return null;
    if (staticOrigins.has("*") || staticOrigins.has(origin)) return origin;
    return (await dynamicOrigins()).has(origin) ? origin : null;
  };

  /** Replaces whatever CORS headers a response carries with the gateway's decision. */
  const corsHeaders = (headers, origin) => {
    if (!origin) return headers;
    for (const h of CORS_RESPONSE_HEADERS) delete headers[h];
    headers["access-control-allow-origin"] = origin;
    headers["access-control-expose-headers"] = "WWW-Authenticate";
    const vary = String(headers.vary ?? "");
    headers.vary = vary ? (/\borigin\b/i.test(vary) ? vary : `${vary}, Origin`) : "Origin";
    return headers;
  };

  /** Streams the request to Hydra's public port under `targetPath` and streams the response back. */
  const proxy = (req, res, targetPath, search, origin = null, body = null, shape = null) => {
    limiter.acquire().then((release) => {
      if (!release) {
        noteRejected(targetPath);
        return json(res, 503, { error: "temporarily_unavailable", error_description: "Upstream busy, retry shortly" }, { "retry-after": "1" });
      }
      res.on("close", release); // the slot is held until the client got the whole response (or left)
      // Only the response tells whether the client left: a request whose body was already read
      // (token CORS check, end session) is `destroyed` by Node once fully consumed.
      if (res.destroyed) return release();
      forward(req, res, targetPath, search, origin, body, shape);
    });
  };

  const forward = (req, res, targetPath, search, origin, body, shape) => {
    if (padStates && req.method === "GET" && AUTHORIZE_PATHS.has(targetPath)) search = padState(search);
    const upstreamReq = http.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port,
        method: req.method,
        path: `${targetPath}${search}`,
        headers: { ...forwardHeaders(req), host: upstream.host },
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (upstreamRes) => {
        const headers = {};
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (!HOP_BY_HOP.has(name)) headers[name] = value;
        }
        if (padStates && headers.location) headers.location = restoreState(headers.location);
        const jsonOk =
          shape &&
          upstreamRes.statusCode === 200 &&
          /^application\/json\b/i.test(String(headers["content-type"] ?? "")) &&
          !headers["content-encoding"];
        if (!jsonOk) {
          res.writeHead(upstreamRes.statusCode ?? 502, corsHeaders(headers, origin));
          upstreamRes.pipe(res);
          return;
        }
        // Small JSON document (userinfo): buffer, reshape, answer with the new length.
        const chunks = [];
        let size = 0;
        upstreamRes.on("data", (c) => {
          size += c.length;
          if (size <= USERINFO_MAX_BYTES) chunks.push(c);
        });
        upstreamRes.on("end", () => {
          let payload = Buffer.concat(chunks);
          if (size <= USERINFO_MAX_BYTES) {
            try {
              payload = Buffer.from(JSON.stringify(shape(JSON.parse(payload.toString("utf8")))));
            } catch {
              /* not shapeable: pass the original through */
            }
          }
          headers["content-length"] = payload.length;
          res.writeHead(200, corsHeaders(headers, origin));
          res.end(payload);
        });
        upstreamRes.on("error", () => res.destroy());
      },
    );
    upstreamReq.on("timeout", () => upstreamReq.destroy(new Error("upstream timeout")));
    upstreamReq.on("error", (err) => {
      log({ level: "error", msg: "upstream request failed", path: targetPath, error: err.message });
      if (!res.headersSent) json(res, 502, { error: "server_error", error_description: "Upstream unavailable" });
      else res.destroy();
    });
    // A body already read for the CORS decision is replayed byte for byte; otherwise stream it.
    if (body) upstreamReq.end(body);
    else req.pipe(upstreamReq);
  };

  const trunc = (v) => String(v ?? "").slice(0, 200);

  /**
   * PER-CLIENT check for an actual token request that carries an Origin. Fails closed: the request is
   * allowed only when the client is identified, resolved, and lists this exact origin itself.
   */
  const decideTokenCors = async (req, body) => {
    const deny = (status, error, error_description, reason, clientId) => ({ ok: false, status, error, error_description, reason, clientId });
    const origin = parseOrigin(req.headers.origin, { canonical: true });
    if (!origin) return deny(403, "access_denied", "Invalid Origin", "invalid_origin");
    const found = extractClientId({
      authorization: req.headers.authorization,
      contentType: req.headers["content-type"],
      body: body.toString("utf8"),
    });
    if (!found.ok) return deny(400, "invalid_request", "Client could not be identified for CORS validation", found.reason);
    let allowed;
    try {
      allowed = await getClientAllowedCorsOrigins(found.clientId);
    } catch (err) {
      log({ level: "error", msg: "client CORS lookup failed", error: err.message });
      return deny(503, "temporarily_unavailable", "Client CORS policy unavailable", "lookup_failed", found.clientId);
    }
    // Unknown client and unlisted origin look the same to the caller (no client enumeration).
    if (!allowed || !allowed.has(origin)) return deny(403, "access_denied", "Origin is not allowed for this client", allowed ? "origin_not_allowed" : "unknown_client", found.clientId);
    return { ok: true, origin };
  };

  /** Fetches Hydra's discovery document and rewrites the endpoint paths; returns the JSON payload. */
  const loadDiscovery = async () => {
    const upstreamRes = await fetchBuffered(new URL(DISCOVERY_PATH, upstream), {
      headers: { accept: "application/json" },
    });
    if (upstreamRes.status !== 200) throw new Error(`discovery returned ${upstreamRes.status}`);
    const doc = JSON.parse(upstreamRes.body.toString("utf8"));
    const issuer = String(doc.issuer ?? "").replace(/\/$/, "");
    const at = (path) => `${issuer}${path}`;
    doc.authorization_endpoint = at("/connect/authorize");
    doc.token_endpoint = at("/connect/token");
    doc.userinfo_endpoint = at("/connect/userinfo");
    doc.jwks_uri = at("/.well-known/openid-configuration/jwks");
    doc.end_session_endpoint = at("/connect/endsession");
    doc.revocation_endpoint = at("/connect/revocation");
    doc.introspection_endpoint = at(INTROSPECT_PATH);
    doc.introspection_endpoint_auth_methods_supported = ["bearer"];
    // Hydra advertises these on its own paths; keep the document self-consistent.
    delete doc.device_authorization_endpoint;
    return JSON.stringify(doc);
  };

  // One upstream fetch at a time (concurrent requests share it); a failed refresh keeps the old copy.
  let discoveryCache = null; // { payload, at }
  let discoveryInflight = null;
  const discoveryPayload = async () => {
    if (discoveryCache && Date.now() - discoveryCache.at < discoveryCacheMs) return discoveryCache.payload;
    discoveryInflight ??= loadDiscovery()
      .then((payload) => {
        if (discoveryCacheMs > 0) discoveryCache = { payload, at: Date.now() };
        return payload;
      })
      .catch((err) => {
        if (!discoveryCache) throw err;
        log({ level: "warn", msg: "discovery refresh failed, serving the cached document", error: err.message });
        return discoveryCache.payload;
      })
      .finally(() => {
        discoveryInflight = null;
      });
    return discoveryInflight;
  };

  const discovery = async (req, res, origin = null) => {
    let payload;
    try {
      payload = await discoveryPayload();
    } catch (err) {
      log({ level: "error", msg: "discovery fetch failed", error: err.message });
      return json(res, 502, { error: "server_error", error_description: "Upstream unavailable" });
    }
    res.writeHead(
      200,
      corsHeaders(
        {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          "cache-control": "public, max-age=60",
        },
        origin,
      ),
    );
    res.end(req.method === "HEAD" ? undefined : payload);
  };

  // JWKS cache: same pattern as discovery (one upstream fetch at a time, stale copy on failure).
  // Only a 200 response is cached; without a cached copy, a failing Hydra is proxied as before.
  let jwksCache = null; // { body, contentType, at }
  let jwksInflight = null;
  const jwksDocument = async () => {
    if (jwksCache && Date.now() - jwksCache.at < jwksCacheMs) return jwksCache;
    jwksInflight ??= fetchBuffered(new URL(HYDRA_JWKS_PATH, upstream), { headers: { accept: "application/json" } })
      .then((r) => {
        if (r.status !== 200) throw new Error(`jwks returned ${r.status}`);
        jwksCache = { body: r.body, contentType: r.headers.get("content-type") ?? "application/json", at: Date.now() };
        return jwksCache;
      })
      .catch((err) => {
        if (!jwksCache) throw err;
        log({ level: "warn", msg: "jwks refresh failed, serving the cached key set", error: err.message });
        return jwksCache;
      })
      .finally(() => {
        jwksInflight = null;
      });
    return jwksInflight;
  };

  const jwks = async (req, res, url, origin) => {
    let doc;
    try {
      doc = await jwksDocument();
    } catch (err) {
      log({ level: "warn", msg: "jwks fetch failed, proxying", error: err.message });
      return proxy(req, res, HYDRA_JWKS_PATH, url.search, origin);
    }
    res.writeHead(
      200,
      corsHeaders(
        {
          "content-type": doc.contentType,
          "content-length": doc.body.length,
          "cache-control": `public, max-age=${Math.floor(jwksCacheMs / 1000)}`,
        },
        origin,
      ),
    );
    res.end(req.method === "HEAD" ? undefined : doc.body);
  };

  /** Asks Hydra's admin API whether `token` is active. Returns the RFC 7662 response body. */
  const adminIntrospect = async (token, scope) => {
    const release = await limiter.acquire();
    if (!release) {
      noteRejected("introspect");
      throw busyError();
    }
    try {
      return await adminIntrospectNow(token, scope);
    } finally {
      release();
    }
  };

  const adminIntrospectNow = async (token, scope) => {
    const form = new URLSearchParams({ token });
    if (scope) form.set("scope", scope);
    const adminRes = await fetchBuffered(`${adminUrl}/admin/oauth2/introspect`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form,
    });
    if (adminRes.status !== 200) throw new Error(`admin introspect returned ${adminRes.status}`);
    return JSON.parse(adminRes.body.toString("utf8"));
  };

  // Active callers only, keyed by a hash of the token (the token itself is never kept), bounded in size.
  const callerCache = new Map(); // sha256(token) -> { result, until }
  const CALLER_CACHE_MAX = 10_000;
  const introspectCaller = async (token) => {
    if (callerCacheMs <= 0) return adminIntrospect(token, requiredScope);
    const key = createHash("sha256").update(token).digest("base64url");
    const hit = callerCache.get(key);
    const now = Date.now();
    if (hit && hit.until > now) return hit.result;
    if (hit) callerCache.delete(key);
    const result = await adminIntrospect(token, requiredScope);
    if (result.active === true) {
      const expMs = Number.isFinite(result.exp) ? result.exp * 1000 : Infinity;
      const until = Math.min(now + callerCacheMs, expMs);
      if (until > now) {
        if (callerCache.size >= CALLER_CACHE_MAX) callerCache.delete(callerCache.keys().next().value);
        callerCache.set(key, { result, until });
      }
    }
    return result;
  };

  /**
   * RFC 7662 token introspection. The endpoint is protected (RFC 7662 §2.1): the caller must
   * present an active access token issued by this Hydra as a Bearer token, optionally with a
   * required scope (INTROSPECT_REQUIRED_SCOPE). Hydra never exposes introspection publicly,
   * so this is the only way resource servers can validate opaque access tokens.
   */
  const introspect = async (req, res) => {
    if (req.method !== "POST") {
      return json(res, 405, { error: "invalid_request", error_description: "Use POST" }, { allow: "POST" });
    }
    const authz = req.headers.authorization ?? "";
    const match = /^Bearer\s+(\S+)$/i.exec(authz);
    if (!match) {
      return json(
        res,
        401,
        { error: "invalid_client", error_description: "Bearer access token required" },
        { "www-authenticate": 'Bearer realm="introspection"' },
      );
    }

    let form;
    try {
      const contentType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (contentType !== "application/x-www-form-urlencoded") {
        return json(res, 415, { error: "invalid_request", error_description: "Use application/x-www-form-urlencoded" });
      }
      form = new URLSearchParams((await readBody(req)).toString("utf8"));
    } catch (err) {
      return json(res, err.status ?? 400, { error: "invalid_request", error_description: err.message });
    }
    const token = form.get("token");
    if (!token) return json(res, 400, { error: "invalid_request", error_description: "token is required" });

    try {
      const caller = await introspectCaller(match[1]);
      if (!caller.active) {
        return json(
          res,
          401,
          { error: "invalid_token", error_description: "Caller token is not active" },
          { "www-authenticate": 'Bearer realm="introspection", error="invalid_token"' },
        );
      }
      const result = await adminIntrospect(token, form.get("scope") ?? "");
      log({ level: "info", msg: "token introspected", caller: caller.client_id ?? null, active: result.active === true });
      return json(res, 200, result);
    } catch (err) {
      if (err.busy) return json(res, 503, { error: "temporarily_unavailable", error_description: "Upstream busy, retry shortly" }, { "retry-after": "1" });
      log({ level: "error", msg: "introspection failed", error: err.message });
      return json(res, 502, { error: "server_error", error_description: "Introspection unavailable" });
    }
  };

  /**
   * /connect/endsession: Duende parity for a missing/blank id_token_hint (see the header comment).
   * A form-encoded POST body is read (max MAX_BODY_BYTES) so its parameters can be checked as well;
   * any other request is forwarded unchanged.
   */
  const endSession = async (req, res, url, origin, bufferedBody) => {
    const query = new URLSearchParams(url.search);
    const contentType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    let body = bufferedBody;
    let form = null;
    if (req.method === "POST" && contentType === "application/x-www-form-urlencoded") {
      if (body === null) {
        try {
          body = await readBody(req);
        } catch (err) {
          return json(res, err.status ?? 400, { error: "invalid_request", error_description: err.message });
        }
      }
      form = new URLSearchParams(body.toString("utf8"));
    }
    let search = url.search;
    if (isHintlessLogout(query, form)) {
      const dropped = new Set(stripHintlessLogout(query));
      const qs = query.toString();
      search = qs ? `?${qs}` : "";
      if (form) {
        for (const name of stripHintlessLogout(form)) dropped.add(name);
        body = Buffer.from(form.toString(), "utf8");
      }
      log({ level: "info", msg: "end session without id_token_hint: ignored parameters (Duende behaviour)", dropped: [...dropped] });
    }
    if (body !== null) {
      // The body is replayed from memory, possibly rewritten: announce its real length.
      req.headers["content-length"] = String(body.length);
      delete req.headers["transfer-encoding"];
    }
    proxy(req, res, ROUTES[ENDSESSION_PATH], search, origin, body, null);
  };

  const handle = async (req, res) => {
    const url = new URL(req.url ?? "/", "http://gateway.local");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    // Decoded (Go routers decode %xx) so an encoded token path cannot dodge the per-client check.
    let decodedPath = url.pathname;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {}
    const tokenEndpoint = TOKEN_PATHS.has(decodedPath.replace(/\/+$/, "") || "/");
    const hasOrigin = req.headers.origin !== undefined;

    let origin = null;
    let bufferedBody = null;
    if (hasOrigin && tokenEndpoint && perClientTokenCors && req.method !== "OPTIONS") {
      // Actual token request: per-client validation, BEFORE anything reaches Hydra. Without an
      // Origin there is no browser CORS to enforce and the request streams through untouched.
      try {
        bufferedBody = await readBody(req);
      } catch (err) {
        return json(res, err.status ?? 400, { error: "invalid_request", error_description: err.message });
      }
      const decision = await decideTokenCors(req, bufferedBody);
      if (!decision.ok) {
        log({ level: "warn", msg: "token request rejected by CORS policy", reason: decision.reason, origin: trunc(req.headers.origin), client_id: decision.clientId ? trunc(decision.clientId) : undefined });
        return json(res, decision.status, { error: decision.error, error_description: decision.error_description }, { vary: "Origin" });
      }
      origin = decision.origin;
    } else if (hasOrigin) {
      origin = await allowedOrigin(req).catch(() => null);
    }

    // CORS preflight for an allowed origin is answered here (Hydra only knows its static list).
    // OPTIONS cannot carry client credentials, so this is the GLOBAL "registered by some client"
    // check only; it grants no token. The per-client decision happens on the POST above.
    if (req.method === "OPTIONS" && origin && req.headers["access-control-request-method"]) {
      res.writeHead(204, {
        ...corsHeaders({}, origin),
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "600",
        "content-length": "0",
      });
      res.end();
      return;
    }
    if (origin) {
      const writeHead = res.writeHead.bind(res);
      res.writeHead = (status, ...rest) => {
        const hdrs = typeof rest[0] === "object" ? rest[0] : rest[1];
        if (hdrs && typeof hdrs === "object") {
          corsHeaders(hdrs, origin);
        } else {
          for (const h of CORS_RESPONSE_HEADERS) res.removeHeader(h);
          res.setHeader("access-control-allow-origin", origin);
          res.setHeader("vary", "Origin");
        }
        return writeHead(status, ...rest);
      };
    }

    if (path === INTROSPECT_PATH) {
      introspect(req, res).catch((err) => {
        log({ level: "error", msg: "introspection crashed", error: err.message });
        if (!res.headersSent) json(res, 500, { error: "server_error" });
      });
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && path === DISCOVERY_PATH) {
      discovery(req, res, origin).catch(() => {
        if (!res.headersSent) json(res, 500, { error: "server_error" });
      });
      return;
    }
    if (jwksCacheMs > 0 && (req.method === "GET" || req.method === "HEAD") && JWKS_PATHS.has(path)) {
      jwks(req, res, url, origin).catch(() => {
        if (!res.headersSent) json(res, 500, { error: "server_error" });
      });
      return;
    }
    // Hydra's admin API lives on another port, but never forward its prefix even by mistake.
    if (path === "/admin" || path.startsWith("/admin/")) {
      return json(res, 404, { error: "not_found" });
    }
    if (path === ENDSESSION_PATH && (req.method === "GET" || req.method === "POST")) {
      return endSession(req, res, url, origin, bufferedBody);
    }
    const shape =
      userinfoOmit.size && USERINFO_PATHS.has(decodedPath.replace(/\/+$/, "")) && (req.method === "GET" || req.method === "POST")
        ? (doc) => {
            if (doc && typeof doc === "object" && !Array.isArray(doc)) for (const c of userinfoOmit) delete doc[c];
            return doc;
          }
        : null;
    proxy(req, res, ROUTES[path] ?? url.pathname, url.search, origin, bufferedBody, shape);
  };

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log({ level: "error", msg: "request failed", error: err.message });
      if (!res.headersSent) json(res, 500, { error: "server_error" });
    });
  });
}

/** GATEWAY_WORKERS: a positive number, or "auto" for one worker per CPU. Anything else means 1. */
export const workerCount = (value, cpus = availableParallelism()) => {
  if (value === undefined || value === "") return 1;
  if (String(value).trim().toLowerCase() === "auto") return Math.max(1, cpus);
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 64) : 1;
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const config = {
    upstreamUrl: process.env.UPSTREAM_URL ?? "http://127.0.0.1:4446",
    adminUrl: process.env.HYDRA_ADMIN_URL ?? "http://127.0.0.1:4445",
    introspectRequiredScope: process.env.INTROSPECT_REQUIRED_SCOPE ?? "",
    corsAllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean),
    corsCacheMs: Number(process.env.CORS_CACHE_SECONDS ?? 30) * 1000,
    dynamicCors: process.env.CORS_FROM_CLIENTS !== "false",
    statePadding: process.env.STATE_PADDING !== "false",
    userinfoOmitClaims: (process.env.USERINFO_OMIT_CLAIMS ?? "").split(",").map((c) => c.trim()).filter(Boolean),
    discoveryCacheMs: Number(process.env.DISCOVERY_CACHE_SECONDS ?? 60) * 1000,
    introspectCallerCacheMs: Number(process.env.INTROSPECT_CALLER_CACHE_SECONDS ?? 30) * 1000,
    jwksCacheMs: Number(process.env.JWKS_CACHE_SECONDS ?? 30) * 1000,
    upstreamMaxInflight: Number(process.env.UPSTREAM_MAX_INFLIGHT ?? 0),
    upstreamQueueTimeoutMs: Number(process.env.UPSTREAM_QUEUE_TIMEOUT_MS ?? 5000),
  };
  const port = Number(process.env.PORT ?? 4444);
  const host = process.env.HOST ?? "0.0.0.0";
  const workers = workerCount(process.env.GATEWAY_WORKERS);
  const listen = () =>
    createGateway(config).listen(port, host, () => {
      const worker = cluster.isWorker ? cluster.worker.id : undefined;
      console.log(JSON.stringify({ level: "info", msg: "oidc-gateway listening", host, port, upstream: config.upstreamUrl, worker }));
    });

  if (workers > 1 && cluster.isPrimary) {
    // Round-robin in the primary on every platform (Windows otherwise leaves it to the OS, which
    // tends to give most connections to one worker).
    cluster.schedulingPolicy = cluster.SCHED_RR;
    let stopping = false;
    for (let i = 0; i < workers; i++) cluster.fork();
    cluster.on("exit", (worker, code, signal) => {
      if (stopping) return;
      console.log(JSON.stringify({ level: "error", msg: "oidc-gateway worker exited, restarting", worker: worker.id, code, signal }));
      setTimeout(() => cluster.fork(), 1000);
    });
    const stop = () => {
      stopping = true;
      for (const w of Object.values(cluster.workers ?? {})) w?.kill();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    console.log(JSON.stringify({ level: "info", msg: "oidc-gateway primary started", workers }));
  } else {
    listen();
  }
}
