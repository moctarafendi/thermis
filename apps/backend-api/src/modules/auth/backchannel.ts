/**
 * Maps an endpoint advertised in Hydra's discovery document (public URL) to the address this
 * service uses to reach Hydra directly on the internal network.
 *
 * With an issuer that has a path prefix (https://host/oidc) Hydra advertises
 * https://host/oidc/oauth2/token, but the reverse proxy strips "/oidc" before the request reaches
 * Hydra: Hydra itself only serves /oauth2/token. Rewriting only protocol and host would therefore
 * produce http://hydra:4446/oidc/oauth2/token (404), so the issuer's path prefix is removed too.
 * An issuer without a path (http://localhost:4444) behaves exactly as before.
 */
export function backchannelUrl(endpoint: string, issuer: string, internalBase: string): string {
  const url = new URL(endpoint);
  const internal = new URL(internalBase);
  const prefix = new URL(issuer).pathname.replace(/\/+$/, "");
  if (prefix && (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) {
    url.pathname = url.pathname.slice(prefix.length) || "/";
  }
  url.protocol = internal.protocol;
  url.host = internal.host;
  return url.href;
}
