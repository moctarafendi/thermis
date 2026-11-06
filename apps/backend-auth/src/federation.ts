import * as oidc from "openid-client";
import { safeFetch, type SafeFetchOptions } from "@thermis/server-kit";
import type { ProviderRuntime } from "./internal-api.js";
import { fillMissingAccessToken } from "./b2c-token-response.js";

export type Profile = {
  email?: string;
  email_verified?: boolean;
  name?: string;
  given_name?: string;
  family_name?: string;
  preferred_username?: string;
  groups?: string[];
  roles?: string[];
};

/**
 * Builds an openid-client configuration from metadata that the management API has
 * already discovered and validated (issuer, endpoint hosts, HTTPS). Every outbound
 * call goes through the SSRF-safe fetcher, restricted to that provider's hosts.
 */
export function relyingParty(p: ProviderRuntime): oidc.Configuration {
  const o = p.oidc!;
  const hosts = [...new Set([o.issuer, o.authorizationEndpoint, o.tokenEndpoint, o.jwksUri, o.userinfoEndpoint].filter(Boolean).map((u) => new URL(u!).hostname))];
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
    const res = await safeFetch(url, { method: options.method, headers: options.headers as Record<string, string>, body: options.body as string | undefined, redirect: "manual" }, fetchOpts);
    return idTokenOnly && String(url) === o.tokenEndpoint ? fillMissingAccessToken(res) : res;
  }) as unknown as oidc.CustomFetch;
  if (p.allowInsecure) oidc.allowInsecureRequests(config);
  return config;
}

/** Stable upstream identifier. Entra `sub` is pairwise per app; `tid:oid` is not. */
export function upstreamSubject(p: ProviderRuntime, claims: oidc.IDToken): string {
  if ((p.type === "ENTRA_ID" || p.type === "ENTRA_EXTERNAL_ID") && typeof claims.oid === "string" && typeof claims.tid === "string") {
    return `${claims.tid}:${claims.oid}`;
  }
  return claims.sub;
}

/** Entra multi-tenant: issuer validation proves *a* tenant signed in; restrict which. */
export function tenantAllowed(p: ProviderRuntime, claims: oidc.IDToken): boolean {
  if (p.type !== "ENTRA_ID" || !p.entra) return true;
  const tid = typeof claims.tid === "string" ? claims.tid.toLowerCase() : "";
  if (p.entra.tenancy === "MULTI_TENANT") return p.entra.allowedTenantIds.map((t) => t.toLowerCase()).includes(tid);
  return /^[0-9a-f-]{36}$/i.test(p.entra.tenantId) ? tid === p.entra.tenantId.toLowerCase() : true;
}

function readPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (cur == null) return undefined;
    cur = Array.isArray(cur) && /^\d+$/.test(seg) ? cur[Number(seg)] : (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

const DEFAULT_MAPPINGS: Record<ProviderRuntime["type"], Record<string, string>> = {
  ENTRA_ID: { email: "email", name: "name", preferred_username: "preferred_username", given_name: "given_name", family_name: "family_name", groups: "groups", roles: "roles" },
  ENTRA_EXTERNAL_ID: { email: "email", name: "name", preferred_username: "preferred_username", given_name: "given_name", family_name: "family_name", roles: "roles" },
  AZURE_AD_B2C: { email: "emails.0", name: "name", given_name: "given_name", family_name: "family_name" },
  GENERIC_OIDC: { email: "email", email_verified: "email_verified", name: "name", given_name: "given_name", family_name: "family_name", preferred_username: "preferred_username", groups: "groups", roles: "roles" },
  LOCAL: {},
};

/** Maps upstream claims to the Thermis profile using defaults + admin-configured mappings. */
export function mapProfile(p: ProviderRuntime, claims: Record<string, unknown>): Profile {
  const mapping = { ...DEFAULT_MAPPINGS[p.type] };
  for (const m of p.claimMappings) mapping[m.targetClaim] = m.sourceClaim;
  const profile: Profile = {};
  const str = (v: unknown) => (typeof v === "string" && v.length <= 500 ? v : undefined);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 200) : typeof v === "string" ? [v] : undefined);
  for (const [target, source] of Object.entries(mapping)) {
    const value = readPath(claims, source);
    if (target === "groups" || target === "roles") {
      const l = list(value);
      if (l) profile[target] = l;
    } else if (target === "email_verified") {
      if (typeof value === "boolean") profile.email_verified = value;
    } else {
      const s = str(value);
      if (s) (profile as Record<string, unknown>)[target] = s;
    }
  }
  if (profile.email) {
    profile.email = profile.email.toLowerCase();
    // email_verified is only true when the IdP asserts it or the admin trusts this directory.
    profile.email_verified = claims.email_verified === true || p.trustEmail;
  }
  return profile;
}
