// POST /connect/introspect (RFC 7662), answered here: Hydra only offers introspection on its admin API.
import { createHash } from "node:crypto";
import { busy, fetchBuffered, json, readBody } from "./http.mjs";
import { busyError } from "./limiter.mjs";
import { createSingleFlight } from "./singleflight.mjs";

const CALLER_CACHE_MAX = 10_000;

/**
 * The endpoint is protected (RFC 7662 §2.1): the caller must present an active access token issued
 * by this Hydra as a Bearer token, optionally with a required scope (INTROSPECT_REQUIRED_SCOPE).
 * Hydra never exposes introspection publicly, so this is the only way resource servers can validate
 * opaque access tokens. An ACTIVE caller is remembered for `callerCacheMs` (never past its `exp`).
 */
/** True when `scope` (space separated, may be empty) is part of the token's granted scope. */
const scopeCovered = (result, scope) => {
  const wanted = String(scope ?? "")
    .split(" ")
    .filter(Boolean);
  if (!wanted.length) return true;
  const granted = new Set(String(result.scope ?? "").split(" "));
  return wanted.every((s) => granted.has(s));
};

/**
 * `tokenCache` (token-cache.mjs) keeps ACTIVE results of the introspected token, with its subject,
 * client and fetch time (revocation markers); an answer from the cache is used for a `scope` request
 * only when the token was granted that scope. The returned handler also offers
 * `lookupToken(token)`: the same cached introspection, for the userinfo cache (its exp and subject).
 */
export function createIntrospectionHandler({
  adminUrl,
  requiredScope,
  callerCacheMs,
  limiter,
  noteRejected,
  log,
  tokenCache,
  onCoalesced = () => {},
  timeoutMs,
}) {
  /** Asks Hydra's admin API whether `token` is active. Returns the RFC 7662 response body. */
  const adminIntrospect = async (token, scope) => {
    const release = await limiter.acquire();
    if (!release) {
      noteRejected("introspect");
      throw busyError();
    }
    try {
      const form = new URLSearchParams({ token });
      if (scope) form.set("scope", scope);
      const adminRes = await fetchBuffered(
        `${adminUrl}/admin/oauth2/introspect`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: form,
        },
        timeoutMs,
      );
      if (adminRes.status !== 200) throw new Error(`admin introspect returned ${adminRes.status}`);
      return JSON.parse(adminRes.body.toString("utf8"));
    } finally {
      release();
    }
  };

  // Active callers only, keyed by a hash of the token (the token itself is never kept), bounded in size.
  const callerCache = new Map(); // sha256(token) -> { result, until }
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

  // Concurrent introspections of the same token (and scope) share one call to Hydra.
  const flights = createSingleFlight({ onCoalesced: () => onCoalesced("introspect") });
  const fromHydra = (token, scope) =>
    flights.run(`${scope}\u0000${createHash("sha256").update(token).digest("base64url")}`, async () => {
      const fetchedAt = Date.now(); // before asking: a revocation after this moment invalidates the entry
      const result = await adminIntrospect(token, scope);
      if (result.active === true) {
        await tokenCache?.set("introspect", token, result, result.exp, { subject: result.sub, clientId: result.client_id, fetchedAt });
      }
      return result;
    });

  const introspectToken = async (token, scope) => {
    const cached = await tokenCache?.get("introspect", token);
    if (cached && cached.active === true && scopeCovered(cached, scope)) return { result: cached, cached: true };
    return { result: await fromHydra(token, scope), cached: false };
  };

  const handler = async (req, res) => {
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
      const contentType = String(req.headers["content-type"] ?? "")
        .split(";")[0]
        .trim()
        .toLowerCase();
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
      const { result, cached } = await introspectToken(token, form.get("scope") ?? "");
      log({ level: "info", msg: "token introspected", caller: caller.client_id ?? null, active: result.active === true, cached });
      return json(res, 200, result);
    } catch (err) {
      if (err.busy) return busy(res);
      log({ level: "error", msg: "introspection failed", error: err.message });
      return json(res, 502, { error: "server_error", error_description: "Introspection unavailable" });
    }
  };
  handler.lookupToken = async (token) => (await introspectToken(token, "")).result;
  return handler;
}
