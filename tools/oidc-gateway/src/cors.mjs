// CORS: origins registered on Hydra clients (`allowed_cors_origins`) or listed statically, and the
// PER-CLIENT policy of the token endpoint (see the header of server.mjs).
import { CORS_RESPONSE_HEADERS, MAX_CLIENT_ID_LENGTH } from "./constants.mjs";
import { trunc } from "./http.mjs";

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

export const normaliseOrigin = (o) => parseOrigin(o);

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
  const type = String(contentType ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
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
      for (const c of await res.json())
        for (const o of c.allowed_cors_origins ?? []) {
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

/** Replaces whatever CORS headers a response carries with the gateway's decision. */
export const corsHeaders = (headers, origin) => {
  if (!origin) return headers;
  for (const h of CORS_RESPONSE_HEADERS) delete headers[h];
  headers["access-control-allow-origin"] = origin;
  headers["access-control-expose-headers"] = "WWW-Authenticate";
  const vary = String(headers.vary ?? "");
  headers.vary = vary ? (/\borigin\b/i.test(vary) ? vary : `${vary}, Origin`) : "Origin";
  return headers;
};

/**
 * The gateway's CORS decisions. `allowedOrigin` is the GLOBAL check ("some client registered it");
 * `decideTokenCors` is the PER-CLIENT check for actual token requests.
 */
export function createCorsPolicy({ config, adminUrl, log }) {
  const staticOrigins = new Set((config.corsAllowedOrigins ?? []).map(normaliseOrigin).filter(Boolean));
  const dynamicOrigins =
    config.dynamicCors === false ? async () => new Set() : clientOrigins({ adminUrl, ttlMs: config.corsCacheMs ?? 30_000, log });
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

  /**
   * PER-CLIENT check for an actual token request that carries an Origin. Fails closed: the request is
   * allowed only when the client is identified, resolved, and lists this exact origin itself.
   */
  const decideTokenCors = async (req, body) => {
    const deny = (status, error, error_description, reason, clientId) => ({
      ok: false,
      status,
      error,
      error_description,
      reason,
      clientId,
    });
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
    if (!allowed || !allowed.has(origin))
      return deny(
        403,
        "access_denied",
        "Origin is not allowed for this client",
        allowed ? "origin_not_allowed" : "unknown_client",
        found.clientId,
      );
    return { ok: true, origin };
  };

  // Per-client policy for token requests. With CORS_FROM_CLIENTS=false there are no client policies,
  // so token requests keep the legacy behaviour (static list only, otherwise Hydra's own CORS).
  const perClientTokenCors = config.dynamicCors !== false;

  return {
    allowedOrigin,
    decideTokenCors,
    perClientTokenCors,
    logRejection: (req, decision) =>
      log({
        level: "warn",
        msg: "token request rejected by CORS policy",
        reason: decision.reason,
        origin: trunc(req.headers.origin),
        client_id: decision.clientId ? trunc(decision.clientId) : undefined,
      }),
  };
}
