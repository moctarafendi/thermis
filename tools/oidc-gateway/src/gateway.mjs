// The gateway: wires the handlers together and routes each request (see the header of server.mjs).
import http from "node:http";
import {
  CORS_RESPONSE_HEADERS,
  DISCOVERY_PATH,
  ENDSESSION_PATH,
  INTROSPECT_PATH,
  JWKS_PATHS,
  REVOCATION_PATHS,
  ROUTES,
  TOKEN_PATHS,
  USERINFO_PATHS,
} from "./constants.mjs";
import { corsHeaders, createCorsPolicy } from "./cors.mjs";
import { createDiscoveryHandler, createJwksHandler } from "./discovery.mjs";
import { createEndSessionHandler } from "./endsession.mjs";
import { json, readBody } from "./http.mjs";
import { createIntrospectionHandler } from "./introspection.mjs";
import { createLimiter, rejectionReporter } from "./limiter.mjs";
import { createLog, logOptionsFromEnv } from "./logger.mjs";
import { createProxy } from "./proxy.mjs";
import { createTokenCache } from "./token-cache.mjs";
import { createSamlForward, isSamlPath } from "./saml-forward.mjs";
import { httpMetrics } from "./metrics.mjs";
import { currentRequestId, REQUEST_ID_HEADER, requestIdFrom, runWithRequestId } from "./request-context.mjs";

export function createGateway(config) {
  const upstream = new URL(config.upstreamUrl);
  const adminUrl = config.adminUrl.replace(/\/$/, "");
  const baseLog = config.log ?? createLog(logOptionsFromEnv());
  // Every line written while a request is handled carries its X-Request-Id, whatever logger is used.
  const log = (entry) => {
    const requestId = currentRequestId();
    baseLog(requestId ? { requestId, ...entry } : entry);
  };
  const jwksCacheMs = config.jwksCacheMs ?? 30_000;
  const limiter = createLimiter(config.upstreamMaxInflight ?? 0, config.upstreamQueueTimeoutMs ?? 5_000);
  // Metrics (METRICS_PORT, main.mjs): request rate/latency per endpoint, limiter rejections, cache hits.
  const metrics = config.metrics ?? null;
  const recordRequest = metrics ? httpMetrics(metrics) : null;
  const rejectedTotal = metrics?.counter("gateway_upstream_rejected_total", "Requests rejected because UPSTREAM_MAX_INFLIGHT was reached.");
  const cacheLookups = metrics?.counter("gateway_token_cache_lookups_total", "Token cache lookups by kind (introspect, userinfo) and result (hit, miss).");
  const reportRejected = rejectionReporter(limiter, log);
  const noteRejected = (what) => {
    rejectedTotal?.inc();
    reportRejected(what);
  };

  // Introspection results and userinfo documents (token-cache.mjs). Off unless configured: the
  // environment default (memory) is set in main.mjs.
  const tokenCache = createTokenCache({
    mode: config.tokenCache ?? "off",
    ttlMs: config.tokenCacheMs ?? 5_000,
    maxEntries: config.tokenCacheMaxEntries ?? 50_000,
    keySecret: config.cacheKeySecret ?? "",
    storeUrl: config.cacheStoreUrl ?? "",
    storeTimeoutMs: config.cacheStoreTimeoutMs ?? 100,
    store: config.cacheStore ?? null,
    log,
    onLookup: (kind, result) => cacheLookups?.inc({ kind, result }),
  });
  const cacheUserinfo = tokenCache.enabled && config.tokenCacheUserinfo !== false;

  const cors = createCorsPolicy({ config, adminUrl, log });
  const proxy = createProxy({ upstream, limiter, noteRejected, padStates: config.statePadding !== false, log });
  const discovery = createDiscoveryHandler({ upstream, ttlMs: config.discoveryCacheMs ?? 60_000, log });
  const jwks = createJwksHandler({ upstream, ttlMs: jwksCacheMs, proxy, log });
  const introspect = createIntrospectionHandler({
    adminUrl,
    requiredScope: config.introspectRequiredScope?.trim() || "",
    callerCacheMs: config.introspectCallerCacheMs ?? 30_000,
    limiter,
    noteRejected,
    log,
    tokenCache,
  });
  const endSession = createEndSessionHandler({ proxy, log });
  const saml = createSamlForward({ bridgeUrl: config.samlBridgeUrl ?? "", log });
  const userinfoOmit = new Set((config.userinfoOmitClaims ?? []).map((c) => String(c).trim()).filter((c) => c && c !== "sub"));

  const handle = async (req, res) => {
    const url = new URL(req.url ?? "/", "http://gateway.local");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    // Decoded (Go routers decode %xx) so an encoded token path cannot dodge the per-client check.
    let decodedPath = url.pathname;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      // malformed %-encoding: keep the raw path (Hydra rejects it)
    }
    // SAML bridge: its own service, before any OIDC handling (no CORS, no Hydra limiter).
    if (isSamlPath(decodedPath)) return saml(req, res);
    const tokenEndpoint = TOKEN_PATHS.has(decodedPath.replace(/\/+$/, "") || "/");
    const hasOrigin = req.headers.origin !== undefined;

    let origin = null;
    let bufferedBody = null;
    if (hasOrigin && tokenEndpoint && cors.perClientTokenCors && req.method !== "OPTIONS") {
      // Actual token request: per-client validation, BEFORE anything reaches Hydra. Without an
      // Origin there is no browser CORS to enforce and the request streams through untouched.
      try {
        bufferedBody = await readBody(req);
      } catch (err) {
        return json(res, err.status ?? 400, { error: "invalid_request", error_description: err.message });
      }
      const decision = await cors.decideTokenCors(req, bufferedBody);
      if (!decision.ok) {
        cors.logRejection(req, decision);
        return json(res, decision.status, { error: decision.error, error_description: decision.error_description }, { vary: "Origin" });
      }
      origin = decision.origin;
    } else if (hasOrigin) {
      origin = await cors.allowedOrigin(req).catch(() => null);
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
    // Revocation: forget the token's cached introspection/userinfo, before Hydra revokes it and again
    // once it answered (an introspection racing the revocation could have cached it in between).
    if (tokenCache.enabled && req.method === "POST" && REVOCATION_PATHS.has(path)) {
      if (!bufferedBody) {
        try {
          bufferedBody = await readBody(req);
        } catch (err) {
          return json(res, err.status ?? 400, { error: "invalid_request", error_description: err.message });
        }
      }
      const revoked = new URLSearchParams(bufferedBody.toString("utf8")).get("token");
      if (revoked) {
        await tokenCache.delete(revoked);
        res.on("finish", () => void tokenCache.delete(revoked));
      }
    }

    const userinfo = USERINFO_PATHS.has(decodedPath.replace(/\/+$/, "")) && (req.method === "GET" || req.method === "POST");
    // Only GET with the token in the Authorization header is cached (a POST may carry it in the body).
    const bearer = userinfo && cacheUserinfo && req.method === "GET" ? /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] : undefined;
    if (bearer) {
      const cached = await tokenCache.get("userinfo", bearer);
      if (cached) return json(res, 200, cached);
    }
    const shape =
      userinfo && (userinfoOmit.size || bearer)
        ? (doc) => {
            if (doc && typeof doc === "object" && !Array.isArray(doc)) {
              for (const c of userinfoOmit) delete doc[c];
              if (bearer) void tokenCache.set("userinfo", bearer, doc);
            }
            return doc;
          }
        : null;
    proxy(req, res, ROUTES[path] ?? url.pathname, url.search, origin, bufferedBody, shape);
  };

  const server = http.createServer((req, res) => {
    // X-Request-Id from the caller or new: returned, in every log line, forwarded to Hydra / the bridge.
    const requestId = requestIdFrom(req.headers[REQUEST_ID_HEADER]);
    req.headers[REQUEST_ID_HEADER] = requestId;
    res.setHeader(REQUEST_ID_HEADER, requestId);
    recordRequest?.(req, res, routeLabel(req.url));
    runWithRequestId(requestId, () =>
      handle(req, res).catch((err) => {
        log({ level: "error", msg: "request failed", error: err.message });
        if (!res.headersSent) json(res, 500, { error: "server_error" });
      }),
    );
  });
  server.on("close", () => tokenCache.close());
  return server;
}

/** A fixed set of route labels for metrics (never the raw path). */
function routeLabel(rawUrl) {
  let path = "/";
  try {
    path = decodeURIComponent(new URL(rawUrl ?? "/", "http://gateway.local").pathname).replace(/\/+$/, "") || "/";
  } catch {
    return "other"; // malformed URL
  }
  if (path === "/saml" || path.startsWith("/saml/")) return "/saml";
  if (path.startsWith("/connect/") || path === "/.well-known/openid-configuration" || path === "/.well-known/openid-configuration/jwks" || path === "/.well-known/jwks.json") return path;
  if (path.startsWith("/oauth2/")) return path.split("/").slice(0, 3).join("/");
  if (path === "/userinfo") return path;
  return "other";
}
