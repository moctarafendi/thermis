// /saml/* is the SAML bridge (tools/saml-bridge), served on the issuer host so the SAML IdP and the
// OIDC issuer share one public address. When SAML_BRIDGE_URL is set the gateway streams those
// requests to the bridge as they are (path, query, body), outside the Hydra concurrency limiter: they
// never reach Hydra here, and the bridge calls back into the gateway for its own OIDC requests.
// Without SAML_BRIDGE_URL, /saml/* answers 404 (it is never passed to Hydra).
import http from "node:http";
import { DEFAULT_UPSTREAM_TIMEOUT_MS, HOP_BY_HOP } from "./constants.mjs";
import { forwardHeaders, json } from "./http.mjs";

export const SAML_PREFIX = "/saml";

/** True for /saml and /saml/... (checked on the decoded path, so %73aml cannot slip past). */
export const isSamlPath = (decodedPath) => decodedPath === SAML_PREFIX || decodedPath.startsWith(`${SAML_PREFIX}/`);

export function createSamlForward({ bridgeUrl, log, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS }) {
  if (!bridgeUrl) return (req, res) => json(res, 404, { error: "not_found" });
  const target = new URL(bridgeUrl);
  return (req, res) => {
    const upstreamReq = http.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: forwardHeaders(req), // keeps Host; adds X-Forwarded-For/Proto/Host
        timeout: timeoutMs,
      },
      (upstreamRes) => {
        const headers = {};
        for (const [name, value] of Object.entries(upstreamRes.headers)) if (!HOP_BY_HOP.has(name)) headers[name] = value;
        res.writeHead(upstreamRes.statusCode ?? 502, headers);
        upstreamRes.pipe(res);
        upstreamRes.on("error", () => res.destroy());
      },
    );
    upstreamReq.on("timeout", () => upstreamReq.destroy(new Error("saml bridge timeout")));
    upstreamReq.on("error", (err) => {
      log({ level: "error", msg: "saml bridge request failed", error: err.message });
      if (!res.headersSent) json(res, 502, { error: "server_error", error_description: "SAML bridge unavailable" });
      else res.destroy();
    });
    req.pipe(upstreamReq);
  };
}
