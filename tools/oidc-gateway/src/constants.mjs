// Paths, limits and header lists shared by the gateway modules.

export const ROUTES = Object.freeze({
  "/connect/authorize": "/oauth2/auth",
  "/connect/token": "/oauth2/token",
  "/connect/userinfo": "/userinfo",
  "/.well-known/openid-configuration/jwks": "/.well-known/jwks.json",
  "/connect/endsession": "/oauth2/sessions/logout",
  "/connect/revocation": "/oauth2/revoke",
});

// Both the Duende-style path and Hydra's native path reach the same Hydra token endpoint.
export const TOKEN_PATHS = new Set(["/connect/token", "/oauth2/token"]);
export const MAX_CLIENT_ID_LENGTH = 255;
export const USERINFO_PATHS = new Set(["/connect/userinfo", "/userinfo"]);
export const USERINFO_MAX_BYTES = 256 * 1024;
export const AUTHORIZE_PATHS = new Set(["/connect/authorize", "/oauth2/auth"]);
export const ENDSESSION_PATH = "/connect/endsession";
export const DISCOVERY_PATH = "/.well-known/openid-configuration";
export const HYDRA_JWKS_PATH = "/.well-known/jwks.json";
export const JWKS_PATHS = new Set(["/.well-known/openid-configuration/jwks", HYDRA_JWKS_PATH]);
export const INTROSPECT_PATH = "/connect/introspect";
export const REVOCATION_PATHS = new Set(["/connect/revocation", "/oauth2/revoke"]);
export const MAX_BODY_BYTES = 16 * 1024;
/** Default of UPSTREAM_TIMEOUT_MS: a request to Hydra (or the SAML bridge) gives up after this long. */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 10_000;

// Hop-by-hop headers must not be forwarded (RFC 9110 §7.6.1).
export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export const CORS_RESPONSE_HEADERS = [
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
];
