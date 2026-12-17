// OidcProviderProbe backed by @thermis/server-kit (SSRF-guarded fetch + metadata checks).
import type { ProviderCheck } from "@thermis/shared";
import {
  checkClientCredentials,
  checkJwks,
  checkScopes,
  checkTls,
  discoverMetadata,
  proxyFor,
  proxySettings,
  validateMetadata,
  type DiscoveryResult,
  type SafeFetchOptions,
} from "@thermis/server-kit";
import type { OidcProviderProbe } from "../../application/identity-providers/ports.js";
import type { ProviderAdapter } from "../../domain/identity-providers/provider-adapters.js";

export class ServerKitOidcProviderProbe implements OidcProviderProbe {
  discover(adapter: ProviderAdapter): Promise<DiscoveryResult> {
    return discoverMetadata(adapter.discoveryUrl, adapter.expectation, adapter.fetchOptions);
  }

  validate(raw: Record<string, unknown>, adapter: ProviderAdapter, checks?: ProviderCheck[]): DiscoveryResult {
    // validateMetadata appends to `checks`: always hand it a fresh array.
    return validateMetadata(raw, adapter.discoveryUrl, adapter.expectation, adapter.fetchOptions, checks ? [...checks] : []);
  }

  checkTls(url: string, fetchOptions: SafeFetchOptions) {
    return checkTls(url, fetchOptions);
  }

  checkJwks(jwksUri: string, fetchOptions: SafeFetchOptions) {
    return checkJwks(jwksUri, fetchOptions);
  }

  checkClientCredentials(
    tokenEndpoint: string,
    clientId: string,
    clientSecret: string | null,
    authMethod: string,
    callbackUrl: string,
    fetchOptions: SafeFetchOptions,
  ) {
    return checkClientCredentials(tokenEndpoint, clientId, clientSecret, authMethod, callbackUrl, fetchOptions);
  }

  checkScopes(configured: string[], supported: string[]) {
    return checkScopes(configured, supported);
  }

  describeOutbound(url: string, fetchOptions: SafeFetchOptions): Record<string, unknown> {
    const env = {
      OUTBOUND_PROXY_URL: !!process.env.OUTBOUND_PROXY_URL,
      HTTPS_PROXY: !!process.env.HTTPS_PROXY,
      NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? null,
    };
    try {
      const settings = proxySettings();
      if (!settings) return { proxy: null, env };
      return {
        proxy: new URL(settings.uri).host,
        viaProxyForThisHost: proxyFor(new URL(url), fetchOptions) !== null,
        noProxy: settings.noProxy,
        allowedHosts: settings.allowedHosts,
        env,
      };
    } catch (err) {
      return { proxyConfigError: (err as Error).message, env };
    }
  }
}
