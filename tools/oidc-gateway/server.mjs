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
// of any registered client (Hydra admin API, cached for CORS_CACHE_SECONDS) or in the static
// CORS_ALLOWED_ORIGINS list. Registering an application in the Thermis portal is therefore enough;
// hydra.yml does not have to be edited per application. Credentials (cookies) are never allowed.
//
// No dependencies; Node >= 22.
import { randomBytes } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";

export const ROUTES = Object.freeze({
  "/connect/authorize": "/oauth2/auth",
  "/connect/token": "/oauth2/token",
  "/connect/userinfo": "/userinfo",
  "/.well-known/openid-configuration/jwks": "/.well-known/jwks.json",
  "/connect/endsession": "/oauth2/sessions/logout",
  "/connect/revocation": "/oauth2/revoke",
});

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

const DISCOVERY_PATH = "/.well-known/openid-configuration";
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

const normaliseOrigin = (o) => {
  try {
    const u = new URL(o);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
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

export function createGateway(config) {
  const upstream = new URL(config.upstreamUrl);
  const adminUrl = config.adminUrl.replace(/\/$/, "");
  const padStates = config.statePadding !== false;
  const requiredScope = config.introspectRequiredScope?.trim() || "";
  const log = config.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const staticOrigins = new Set((config.corsAllowedOrigins ?? []).map(normaliseOrigin).filter(Boolean));
  const dynamicOrigins = config.dynamicCors === false ? async () => new Set() : clientOrigins({ adminUrl, ttlMs: config.corsCacheMs ?? 30_000, log });

  /** The request's Origin when it is allowed, otherwise null (Hydra's own CORS config then applies). */
  const allowedOrigin = async (req) => {
    const origin = normaliseOrigin(String(req.headers.origin ?? ""));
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
  const proxy = (req, res, targetPath, search, origin = null) => {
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
        res.writeHead(upstreamRes.statusCode ?? 502, corsHeaders(headers, origin));
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("timeout", () => upstreamReq.destroy(new Error("upstream timeout")));
    upstreamReq.on("error", (err) => {
      log({ level: "error", msg: "upstream request failed", path: targetPath, error: err.message });
      if (!res.headersSent) json(res, 502, { error: "server_error", error_description: "Upstream unavailable" });
      else res.destroy();
    });
    req.pipe(upstreamReq);
  };

  /** Fetches Hydra's discovery document and rewrites the endpoint paths. */
  const discovery = async (req, res, origin = null) => {
    let doc;
    try {
      const upstreamRes = await fetchBuffered(new URL(DISCOVERY_PATH, upstream), {
        headers: { accept: "application/json" },
      });
      if (upstreamRes.status !== 200) throw new Error(`discovery returned ${upstreamRes.status}`);
      doc = JSON.parse(upstreamRes.body.toString("utf8"));
    } catch (err) {
      log({ level: "error", msg: "discovery fetch failed", error: err.message });
      return json(res, 502, { error: "server_error", error_description: "Upstream unavailable" });
    }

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

    const payload = JSON.stringify(doc);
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

  /** Asks Hydra's admin API whether `token` is active. Returns the RFC 7662 response body. */
  const adminIntrospect = async (token, scope) => {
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
      const caller = await adminIntrospect(match[1], requiredScope);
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
      log({ level: "error", msg: "introspection failed", error: err.message });
      return json(res, 502, { error: "server_error", error_description: "Introspection unavailable" });
    }
  };

  const handle = async (req, res) => {
    const url = new URL(req.url ?? "/", "http://gateway.local");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const origin = req.headers.origin ? await allowedOrigin(req).catch(() => null) : null;

    // CORS preflight for an allowed origin is answered here (Hydra only knows its static list).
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
    // Hydra's admin API lives on another port, but never forward its prefix even by mistake.
    if (path === "/admin" || path.startsWith("/admin/")) {
      return json(res, 404, { error: "not_found" });
    }
    proxy(req, res, ROUTES[path] ?? url.pathname, url.search, origin);
  };

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log({ level: "error", msg: "request failed", error: err.message });
      if (!res.headersSent) json(res, 500, { error: "server_error" });
    });
  });
}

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
  };
  const port = Number(process.env.PORT ?? 4444);
  const host = process.env.HOST ?? "0.0.0.0";
  createGateway(config).listen(port, host, () => {
    console.log(JSON.stringify({ level: "info", msg: "oidc-gateway listening", host, port, upstream: config.upstreamUrl }));
  });
}
