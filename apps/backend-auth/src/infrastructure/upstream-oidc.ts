// openid-client configuration for an upstream identity provider (outbound calls go through the
// SSRF-safe fetcher of @thermis/server-kit).
import * as oidc from "openid-client";
import { safeFetch, type SafeFetchOptions } from "@thermis/server-kit";
import type { ProviderRuntime } from "../application/ports.js";
import { fillMissingAccessToken } from "./b2c-token-response.js";

/**
 * Builds an openid-client configuration from metadata that the management API has
 * already discovered and validated (issuer, endpoint hosts, HTTPS). Every outbound
 * call goes through the SSRF-safe fetcher, restricted to that provider's hosts.
 */
export function relyingParty(p: ProviderRuntime): oidc.Configuration {
  const o = p.oidc!;
  const hosts = [
    ...new Set(
      [o.issuer, o.authorizationEndpoint, o.tokenEndpoint, o.jwksUri, o.userinfoEndpoint].filter(Boolean).map((u) => new URL(u!).hostname),
    ),
  ];
  const fetchOpts: SafeFetchOptions = { allowedHostSuffixes: hosts, allowLoopbackHttp: p.allowInsecure };
  const server: oidc.ServerMetadata = {
    // For Entra multi-tenant this is the `{tenantid}` template; openid-client resolves it
    // per token from the `tid` claim, and tenantAllowed() restricts which tenants may sign in.
    issuer: o.issuer,
    authorization_endpoint: o.authorizationEndpoint,
    token_endpoint: o.tokenEndpoint,
    jwks_uri: o.jwksUri,
    ...(o.userinfoEndpoint ? { userinfo_endpoint: o.userinfoEndpoint } : {}),
    ...(o.endSessionEndpoint ? { end_session_endpoint: o.endSessionEndpoint } : {}),
  };
  const auth =
    o.tokenEndpointAuthMethod === "none" || !o.clientSecret
      ? oidc.None()
      : o.tokenEndpointAuthMethod === "client_secret_basic"
        ? oidc.ClientSecretBasic(o.clientSecret)
        : oidc.ClientSecretPost(o.clientSecret);
  const config = new oidc.Configuration(server, o.clientId, undefined, auth);
  // B2C answers with an ID token only unless a resource scope is requested; see b2c-token-response.ts.
  const idTokenOnly = p.type === "AZURE_AD_B2C";
  config[oidc.customFetch] = (async (url: string, options: oidc.CustomFetchOptions) => {
    const res = await safeFetch(
      url,
      {
        method: options.method,
        headers: options.headers as Record<string, string>,
        body: options.body as string | undefined,
        redirect: "manual",
      },
      fetchOpts,
    );
    // safeFetch returns undici's Response type; at runtime it is the global Response.
    return idTokenOnly && String(url) === o.tokenEndpoint ? fillMissingAccessToken(res as unknown as Response) : res;
  }) as unknown as oidc.CustomFetch;
  if (p.allowInsecure) oidc.allowInsecureRequests(config);
  return config;
}
