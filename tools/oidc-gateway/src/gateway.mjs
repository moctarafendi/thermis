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

export function createGateway(config) {
  const upstream = new URL(config.upstreamUrl);
  const adminUrl = config.adminUrl.replace(/\/$/, "");
  const log = config.log ?? createLog(logOptionsFromEnv());
  const jwksCacheMs = config.jwksCacheMs ?? 30_000;
  const limiter = createLimiter(config.upstreamMaxInflight ?? 0, config.upstreamQueueTimeoutMs ?? 5_000);
  const noteRejected = rejectionReporter(limiter, log);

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
    } catch {}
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
    handle(req, res).catch((err) => {
      log({ level: "error", msg: "request failed", error: err.message });
      if (!res.headersSent) json(res, 500, { error: "server_error" });
    });
  });
  server.on("close", () => tokenCache.close());
  return server;
}
