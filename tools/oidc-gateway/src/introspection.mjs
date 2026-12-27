// POST /connect/introspect (RFC 7662), answered here: Hydra only offers introspection on its admin API.
import { createHash } from "node:crypto";
import { extractClientId } from "./cors.mjs";
import { busy, fetchBuffered, json, readBody } from "./http.mjs";
import { busyError } from "./limiter.mjs";
import { createSingleFlight } from "./singleflight.mjs";

const CALLER_CACHE_MAX = 10_000;
// Token endpoint answers that refuse the client itself (bad secret, grant or scope not allowed, token
// hook denial). Any other 4xx (404, 408, 429, ...) says nothing about the credentials: it is a 502.
const CLIENT_REFUSED = new Set([400, 401, 403]);

/**
 * The endpoint is protected (RFC 7662 §2.1). The caller authenticates in one of two ways:
 *  - `Authorization: Bearer <access token>` issued by this Hydra;
 *  - `Authorization: Basic base64(client_id:secret)` of an M2M client (client_credentials grant,
 *    client_secret_basic), the way resource servers call Duende. Hydra cannot check a client secret
 *    without issuing a token, so the header is forwarded unchanged to its token endpoint as a
 *    client_credentials request: a token issued = a valid caller. `basicAuth: false` turns this off.
 * Either way the caller must also hold INTROSPECT_REQUIRED_SCOPE when it is set.
 * Hydra never exposes introspection publicly, so this is the only way resource servers can validate
 * opaque access tokens. A valid caller is remembered for `callerCacheMs` (never past its token's
 * `exp`); a rejected one never is. Secrets and the Authorization header are never logged or kept
 * (cache keys are hashes).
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
  tokenUrl,
  basicAuth = false,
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

  /**
   * Checks Basic client credentials with a client_credentials request to Hydra's token endpoint.
   * Returns `{ active: true, client_id, exp }`, or `{ active: false, client_id, status, reason }` when
   * Hydra refuses the client (400/401/403, or `access_denied` from the token hook whatever the status).
   * Anything else (other statuses, not JSON, timeout) throws: the caller must not be told its secret
   * is wrong.
   */
  const verifyBasic = async (authorization, clientId) => {
    const release = await limiter.acquire();
    if (!release) {
      noteRejected("introspect");
      throw busyError();
    }
    try {
      const form = new URLSearchParams({ grant_type: "client_credentials" });
      if (requiredScope) form.set("scope", requiredScope);
      const tokenRes = await fetchBuffered(
        tokenUrl,
        {
          method: "POST",
          headers: { authorization, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: form,
        },
        timeoutMs,
      );
      let body = null;
      try {
        body = JSON.parse(tokenRes.body.toString("utf8"));
      } catch {
        body = null;
      }
      if (tokenRes.status === 200 && typeof body?.access_token === "string") {
        const exp = Number.isFinite(body.expires_in) ? Math.floor(Date.now() / 1000) + body.expires_in : undefined;
        return { active: true, client_id: clientId, exp };
      }
      if (CLIENT_REFUSED.has(tokenRes.status) || body?.error === "access_denied") {
        // The OAuth error code (invalid_client, invalid_scope, unauthorized_client, ...) is safe to log.
        const reason = typeof body?.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? body.error : null;
        return { active: false, client_id: clientId, status: tokenRes.status, reason };
      }
      throw new Error(`token endpoint returned ${tokenRes.status}`);
    } finally {
      release();
    }
  };

  // Valid callers only, keyed by a hash of the token or Basic header (neither is ever kept), bounded in size.
  const callerCache = new Map(); // sha256(token | "basic\0" + header) -> { result, until }
  const callerFlights = createSingleFlight();
  const cachedCaller = (key, check) => {
    if (callerCacheMs <= 0) return check();
    const hit = callerCache.get(key);
    const now = Date.now();
    if (hit && hit.until > now) return hit.result;
    if (hit) callerCache.delete(key);
    return callerFlights.run(key, async () => {
      const result = await check();
      if (result.active === true) {
        const expMs = Number.isFinite(result.exp) ? result.exp * 1000 : Infinity;
        const until = Math.min(Date.now() + callerCacheMs, expMs);
        if (until > Date.now()) {
          if (callerCache.size >= CALLER_CACHE_MAX) callerCache.delete(callerCache.keys().next().value);
          callerCache.set(key, { result, until });
        }
      }
      return result;
    });
  };
  const introspectCaller = (token) =>
    cachedCaller(createHash("sha256").update(token).digest("base64url"), () => adminIntrospect(token, requiredScope));
  const basicCaller = (authorization, clientId) =>
    cachedCaller(createHash("sha256").update(`basic\u0000${authorization}`).digest("base64url"), () =>
      verifyBasic(authorization, clientId),
    );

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
    const authz = String(req.headers.authorization ?? "");
    const challenge = basicAuth ? 'Basic realm="introspection", Bearer realm="introspection"' : 'Bearer realm="introspection"';
    const bearer = /^Bearer\s+(\S+)$/i.exec(authz);
    let basicClientId = null;
    if (!bearer && basicAuth && /^basic\b/i.test(authz)) {
      const parsed = extractClientId({ authorization: authz });
      if (!parsed.ok) {
        return json(
          res,
          401,
          { error: "invalid_client", error_description: "Client authentication failed" },
          { "www-authenticate": challenge },
        );
      }
      basicClientId = parsed.clientId;
    } else if (!bearer) {
      return json(
        res,
        401,
        { error: "invalid_client", error_description: "Bearer access token required" },
        { "www-authenticate": challenge },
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
      if (basicClientId !== null) {
        const caller = await basicCaller(authz, basicClientId);
        if (!caller.active) {
          log({ level: "warn", msg: "introspection caller rejected", caller: basicClientId, status: caller.status, reason: caller.reason });
          return json(
            res,
            401,
            { error: "invalid_client", error_description: "Client authentication failed" },
            { "www-authenticate": challenge },
          );
        }
        const { result, cached } = await introspectToken(token, form.get("scope") ?? "");
        log({ level: "info", msg: "token introspected", caller: basicClientId, auth: "basic", active: result.active === true, cached });
        return json(res, 200, result);
      }
      const caller = await introspectCaller(bearer[1]);
      if (!caller.active) {
        return json(
          res,
          401,
          { error: "invalid_token", error_description: "Caller token is not active" },
          { "www-authenticate": 'Bearer realm="introspection", error="invalid_token"' },
        );
      }
      const { result, cached } = await introspectToken(token, form.get("scope") ?? "");
      log({
        level: "info",
        msg: "token introspected",
        caller: caller.client_id ?? null,
        auth: "bearer",
        active: result.active === true,
        cached,
      });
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
