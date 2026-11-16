/**
 * Public path helper.
 *
 * Behind the reverse proxy this app is published under a path prefix (for example
 * https://stg-thermis.astra.co.id/auth). The proxy strips the prefix before forwarding, so the
 * Express routes stay `/login`, `/consent`, ... while every URL that a *browser* has to follow
 * (links, form actions, redirects, stylesheet) must carry the prefix again.
 *
 * The prefix is derived from PUBLIC_URL, the same value the upstream redirect URIs use, so the two
 * can never disagree. PUBLIC_URL without a path (local development, http://localhost:3001) gives
 * an empty prefix and every helper then returns the path unchanged.
 */

/** "/auth" for https://host/auth/, "" for https://host. Never ends with a slash. */
export function basePathOf(publicUrl: string): string {
  const path = new URL(publicUrl).pathname.replace(/\/+$/, "");
  return path === "/" ? "" : path;
}

/** Prefixes an app-internal path ("/login?x=1") with the public base path. */
export function publicPath(basePath: string, path: string): string {
  if (!path.startsWith("/")) throw new Error(`publicPath expects an absolute path, got "${path}"`);
  return `${basePath}${path}`;
}

/** Absolute public URL of an app-internal path, e.g. https://host/auth/federation/callback/x. */
export function publicUrl(publicBase: string, path: string): string {
  return `${new URL(publicBase).origin}${publicPath(basePathOf(publicBase), path)}`;
}

/**
 * URL of an incoming federation callback as the IdP sent it, for openid-client's code exchange.
 * The proxy strips the public prefix, so `req.originalUrl` is "/federation/callback/x?code=..".
 * openid-client derives the `redirect_uri` of the token request from this URL, and it must equal
 * the one used in the authorization request (public https URL including the prefix), so the path
 * comes from the public callback URL and only the query string from the incoming request.
 */
export function incomingCallbackUrl(publicBase: string, slug: string, originalUrl: string): URL {
  const url = new URL(publicUrl(publicBase, `/federation/callback/${slug}`));
  url.search = new URL(originalUrl, "http://internal.invalid").search;
  return url;
}
