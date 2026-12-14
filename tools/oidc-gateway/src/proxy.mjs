// Streams a request to Hydra's public port and the response back, behind the concurrency limiter.
import http from "node:http";
import { AUTHORIZE_PATHS, DEFAULT_UPSTREAM_TIMEOUT_MS, HOP_BY_HOP, USERINFO_MAX_BYTES } from "./constants.mjs";
import { corsHeaders } from "./cors.mjs";
import { busy, forwardHeaders, json } from "./http.mjs";
import { padState, restoreState } from "./state-padding.mjs";

/**
 * Returns `proxy(req, res, targetPath, search, origin, body, shape)`.
 * `body`: a request body already read (replayed byte for byte), otherwise the request is streamed.
 * `shape(doc)`: optional rewrite of a small JSON 200 response (userinfo claims).
 */
export function createProxy({ upstream, limiter, noteRejected, padStates, log, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS }) {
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
        timeout: timeoutMs,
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

  return (req, res, targetPath, search, origin = null, body = null, shape = null) => {
    limiter.acquire().then((release) => {
      if (!release) {
        noteRejected(targetPath);
        return busy(res);
      }
      res.on("close", release); // the slot is held until the client got the whole response (or left)
      // Only the response tells whether the client left: a request whose body was already read
      // (token CORS check, end session) is `destroyed` by Node once fully consumed.
      if (res.destroyed) return release();
      forward(req, res, targetPath, search, origin, body, shape);
    });
  };
}
