import type { Server } from "node:http";

/**
 * How long the internal listener keeps an idle keep-alive connection open. Hydra calls the token
 * hook on every token through Go's HTTP client, which reuses idle connections for up to 90 s and
 * ignores the server's Keep-Alive hint. With Node's default of 5 s, Hydra could send a hook request
 * on a connection Node is closing at that very moment: the request fails, Go does not retry a POST,
 * and the client's token request fails with it. Keeping the connection longer than the client
 * means the client always closes it first. Node clients (login app, SAML bridge) follow the hint.
 */
export const INTERNAL_KEEP_ALIVE_MS = 95_000;

/** Lets idle connections outlive the client's own idle timeout (`ms`). Returns the server. */
export function outlastClientKeepAlive<S extends Server>(server: S, ms = INTERNAL_KEEP_ALIVE_MS): S {
  server.keepAliveTimeout = ms;
  // Must exceed keepAliveTimeout, or Node may drop a connection while the next request's headers arrive.
  server.headersTimeout = ms + 1_000;
  return server;
}
