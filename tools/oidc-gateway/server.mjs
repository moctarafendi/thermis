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
//   /saml/*                                    -> SAML bridge (SAML_BRIDGE_URL; 404 when unset)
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
// Token cache (src/token-cache.mjs, TOKEN_CACHE=off|memory|store; unset = store when CACHE_STORE_URL is
// set, memory otherwise): introspection results and userinfo documents. memory: per process for TOKEN_CACHE_SECONDS (5). store: shared through Redis for
// CACHE_STORE_TTL_SECONDS (300, at most 3600), CACHE_STORE_URL + CACHE_KEY_SECRET (the same on every
// gateway and on the management API, which writes revocation markers), CACHE_STORE_TIMEOUT_MS (100).
// Circuit breaker: CACHE_BREAKER_FAILURE_RATIO (0.5) of the last CACHE_BREAKER_MIN_CALLS (20) calls
// within CACHE_BREAKER_WINDOW_SECONDS (10), or an unreachable store. Concurrent lookups of one token share one call (singleflight.mjs).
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
// first in load tests. Caches are per worker. In production, prefer more gateway containers (one worker each) over more workers.
//
// No dependencies; Node >= 22.
//
// Code layout (src/): gateway.mjs routes each request; proxy.mjs (streaming + limiter),
// cors.mjs, discovery.mjs (discovery + JWKS caches), introspection.mjs, endsession.mjs,
// token-cache.mjs + resp-client.mjs (Redis) + singleflight.mjs, state-padding.mjs, limiter.mjs,
// logger.mjs (LOG_ENABLED / LOG_LEVEL), main.mjs (env, cluster).
import { pathToFileURL } from "node:url";
import { start } from "./src/main.mjs";

export { ROUTES } from "./src/constants.mjs";
export { padState, restoreState } from "./src/state-padding.mjs";
export { isHintlessLogout, stripHintlessLogout } from "./src/endsession.mjs";
export { clientCorsOrigins, clientOrigins, extractClientId, parseOrigin } from "./src/cors.mjs";
export { createLimiter } from "./src/limiter.mjs";
export { createLog } from "./src/logger.mjs";
export { createGateway } from "./src/gateway.mjs";
export { configFromEnv, numberFromEnv, workerCount } from "./src/main.mjs";

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) start();
