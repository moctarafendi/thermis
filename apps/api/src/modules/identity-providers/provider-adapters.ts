import type { DiscoveryRequest } from "@thermis/shared";
import type { MetadataExpectation, SafeFetchOptions } from "@thermis/server-kit";

/**
 * Provider adapters translate type-specific configuration into
 *   - the discovery document URL,
 *   - the rules the discovered issuer and endpoints must satisfy,
 *   - an outbound host allow-list for the SSRF-safe fetcher.
 * Each Microsoft product has its own adapter: their authority formats, issuers and
 * policy handling differ and must not be conflated.
 */
export interface ProviderAdapter {
  authority: string;
  discoveryUrl: string;
  expectation: MetadataExpectation;
  fetchOptions: SafeFetchOptions;
}

export interface AdapterSettings {
  allowInsecure: boolean;
  genericHostAllowlist: string[];
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WELL_KNOWN = "/.well-known/openid-configuration";

const trimSlash = (s: string) => s.replace(/\/+$/, "");

export function adapterFor(req: DiscoveryRequest, settings: AdapterSettings): ProviderAdapter {
  switch (req.type) {
    case "ENTRA_ID":
      return entraIdAdapter(req.tenantId, req.tenancy ?? "SINGLE_TENANT", req.cloudInstance ?? "https://login.microsoftonline.com");
    case "AZURE_AD_B2C":
      return azureB2cAdapter(req.tenantName, req.tenantId, req.policy, req.customDomain ?? "");
    case "ENTRA_EXTERNAL_ID":
      return externalIdAdapter(req.tenantSubdomain, req.tenantId, req.customDomain ?? "");
    case "GENERIC_OIDC":
      return genericAdapter(req.discoveryUrl ?? "", req.issuer ?? "", settings);
  }
}

/** Microsoft Entra ID (workforce). */
export function entraIdAdapter(tenantId: string, tenancy: "SINGLE_TENANT" | "MULTI_TENANT", cloudInstance: string): ProviderAdapter {
  const cloud = trimSlash(cloudInstance);
  const host = new URL(cloud).hostname;
  // Multi-tenant uses the `organizations` authority; tenants are then restricted by an
  // explicit allow-list checked by the login app against the `tid` claim.
  const segment = tenancy === "MULTI_TENANT" ? "organizations" : tenantId;
  const authority = `${cloud}/${segment}/v2.0`;
  return {
    authority,
    discoveryUrl: `${authority}${WELL_KNOWN}`,
    fetchOptions: { allowedHostSuffixes: [host, "login.windows.net", "graph.microsoft.com"] },
    expectation: {
      allowedEndpointHosts: [host, "graph.microsoft.com"],
      validateIssuer(issuer) {
        if (tenancy === "MULTI_TENANT") {
          return issuer === `${cloud}/{tenantid}/v2.0` ? null : `expected ${cloud}/{tenantid}/v2.0 for a multi-tenant authority`;
        }
        const m = issuer.match(new RegExp(`^${escape(cloud)}/([0-9a-f-]{36})/v2\\.0$`, "i"));
        if (!m) return `expected ${cloud}/<tenant-guid>/v2.0`;
        if (GUID_RE.test(tenantId) && m[1]!.toLowerCase() !== tenantId.toLowerCase()) return `issuer tenant ${m[1]} does not match configured tenant ${tenantId}`;
        return null;
      },
    },
  };
}

/** Existing Azure AD B2C tenants. Every policy / user flow is a separate provider. */
export function azureB2cAdapter(tenantName: string, tenantId: string, policy: string, customDomain: string): ProviderAdapter {
  const host = (customDomain || `${tenantName}.b2clogin.com`).toLowerCase();
  // b2clogin.com uses {tenant}.onmicrosoft.com in the path; custom domains use the tenant id.
  const tenantSegment = customDomain ? tenantId : `${tenantName}.onmicrosoft.com`;
  const authority = `https://${host}/${tenantSegment}/${policy}/v2.0`;
  return {
    authority,
    discoveryUrl: `https://${host}/${tenantSegment}/${policy}/v2.0${WELL_KNOWN}`,
    fetchOptions: { allowedHostSuffixes: [host] },
    expectation: {
      allowedEndpointHosts: [host],
      validateIssuer(issuer) {
        const expected = `https://${host}/${tenantId.toLowerCase()}/v2.0/`;
        return issuer.toLowerCase() === expected ? null : `expected ${expected}`;
      },
    },
  };
}

/**
 * Microsoft Entra External ID (CIAM). Not B2C: the authority is
 * {subdomain}.ciamlogin.com/{tenantId}, user flows are bound to the app registration
 * (no policy in the URL), and the published issuer host has been observed both as
 * {subdomain}.ciamlogin.com and {tenantId}.ciamlogin.com. The issuer is therefore
 * taken from the tenant's own metadata, constrained to this tenant's hosts and path,
 * and then enforced exactly on every ID token by the login app.
 */
export function externalIdAdapter(tenantSubdomain: string, tenantId: string, customDomain: string): ProviderAdapter {
  const host = (customDomain || `${tenantSubdomain}.ciamlogin.com`).toLowerCase();
  const tenantHost = `${tenantId.toLowerCase()}.ciamlogin.com`;
  const authority = `https://${host}/${tenantId}/v2.0`;
  const hosts = [host, tenantHost, `${tenantSubdomain.toLowerCase()}.ciamlogin.com`];
  return {
    authority,
    discoveryUrl: `${authority}${WELL_KNOWN}`,
    fetchOptions: { allowedHostSuffixes: hosts },
    expectation: {
      allowedEndpointHosts: hosts,
      validateIssuer(issuer) {
        let url: URL;
        try {
          url = new URL(issuer);
        } catch {
          return "not a URL";
        }
        if (!hosts.includes(url.hostname.toLowerCase())) return `issuer host ${url.hostname} does not belong to this tenant`;
        if (!url.pathname.toLowerCase().startsWith(`/${tenantId.toLowerCase()}/`)) return `issuer path does not contain tenant ${tenantId}`;
        return null;
      },
    },
  };
}

/** Any standards-compliant OpenID Provider. */
export function genericAdapter(discoveryUrl: string, issuer: string, settings: AdapterSettings): ProviderAdapter {
  const url = discoveryUrl || `${trimSlash(issuer)}${WELL_KNOWN}`;
  // OIDC Discovery §4.3: the issuer must equal the URL the configuration was fetched from.
  const expectedIssuer = issuer
    ? trimSlash(issuer)
    : url.endsWith(WELL_KNOWN)
      ? url.slice(0, -WELL_KNOWN.length)
      : null;
  const fetchOptions: SafeFetchOptions = {
    allowLoopbackHttp: settings.allowInsecure,
    ...(settings.genericHostAllowlist.length ? { allowedHostSuffixes: settings.genericHostAllowlist } : {}),
  };
  return {
    authority: expectedIssuer ?? url,
    discoveryUrl: url,
    fetchOptions,
    expectation: {
      allowedEndpointHosts: [],
      validateIssuer(actual) {
        if (!expectedIssuer) return "cannot derive the expected issuer; provide the issuer explicitly";
        return trimSlash(actual) === expectedIssuer ? null : `expected ${expectedIssuer}`;
      },
    },
  };
}

interface ProviderLike {
  type: string;
  oidc?: { issuer: string } | null;
  entraId?: { tenantId: string; tenancy: "SINGLE_TENANT" | "MULTI_TENANT"; cloudInstance: string } | null;
  azureB2c?: { tenantName: string; tenantId: string; policy: string; customDomain: string | null } | null;
  externalId?: { tenantSubdomain: string; tenantId: string; customDomain: string | null } | null;
}

export function providerAuthority(p: ProviderLike): string | null {
  if (p.entraId) return entraIdAdapter(p.entraId.tenantId, p.entraId.tenancy, p.entraId.cloudInstance).authority;
  if (p.azureB2c) return azureB2cAdapter(p.azureB2c.tenantName, p.azureB2c.tenantId, p.azureB2c.policy, p.azureB2c.customDomain ?? "").authority;
  if (p.externalId) return externalIdAdapter(p.externalId.tenantSubdomain, p.externalId.tenantId, p.externalId.customDomain ?? "").authority;
  return p.oidc?.issuer ?? null;
}

function escape(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
