// Discovery document (rewritten to the /connect/* layout) and JWKS, both cached.
import { DEFAULT_UPSTREAM_TIMEOUT_MS, DISCOVERY_PATH, HYDRA_JWKS_PATH, INTROSPECT_PATH } from "./constants.mjs";
import { cachedDocument } from "./cached-document.mjs";
import { corsHeaders } from "./cors.mjs";
import { fetchBuffered, json } from "./http.mjs";

/** GET/HEAD /.well-known/openid-configuration, cached for `ttlMs` (stale copy while Hydra is down). */
export function createDiscoveryHandler({ upstream, ttlMs, log, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS, introspectBasicAuth = true }) {
  /** Fetches Hydra's discovery document and rewrites the endpoint paths; returns the JSON payload. */
  const loadDiscovery = async () => {
    const upstreamRes = await fetchBuffered(new URL(DISCOVERY_PATH, upstream), { headers: { accept: "application/json" } }, timeoutMs);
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
    doc.introspection_endpoint_auth_methods_supported = introspectBasicAuth ? ["client_secret_basic", "bearer"] : ["bearer"];
    // Hydra advertises these on its own paths; keep the document self-consistent.
    delete doc.device_authorization_endpoint;
    return JSON.stringify(doc);
  };

  const payload = cachedDocument({
    ttlMs,
    load: loadDiscovery,
    onStale: (err) => log({ level: "warn", msg: "discovery refresh failed, serving the cached document", error: err.message }),
  });

  return async (req, res, origin = null) => {
    let body;
    try {
      body = await payload();
    } catch (err) {
      log({ level: "error", msg: "discovery fetch failed", error: err.message });
      return json(res, 502, { error: "server_error", error_description: "Upstream unavailable" });
    }
    res.writeHead(
      200,
      corsHeaders(
        {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "cache-control": "public, max-age=60",
        },
        origin,
      ),
    );
    res.end(req.method === "HEAD" ? undefined : body);
  };
}

/**
 * GET/HEAD of the JWKS, cached for `ttlMs` (> 0). Only a 200 response is cached; without a cached
 * copy, a failing Hydra is proxied as before.
 */
export function createJwksHandler({ upstream, ttlMs, proxy, log, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS }) {
  const document = cachedDocument({
    ttlMs,
    load: () =>
      fetchBuffered(new URL(HYDRA_JWKS_PATH, upstream), { headers: { accept: "application/json" } }, timeoutMs).then((r) => {
        if (r.status !== 200) throw new Error(`jwks returned ${r.status}`);
        return { body: r.body, contentType: r.headers.get("content-type") ?? "application/json" };
      }),
    onStale: (err) => log({ level: "warn", msg: "jwks refresh failed, serving the cached key set", error: err.message }),
  });

  return async (req, res, url, origin) => {
    let doc;
    try {
      doc = await document();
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
          "cache-control": `public, max-age=${Math.floor(ttlMs / 1000)}`,
        },
        origin,
      ),
    );
    res.end(req.method === "HEAD" ? undefined : doc.body);
  };
}
