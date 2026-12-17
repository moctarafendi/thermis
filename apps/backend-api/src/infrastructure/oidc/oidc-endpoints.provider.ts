import type { OidcEndpoints } from "@thermis/shared";
import type { OidcEndpointsProvider } from "../../application/applications/ports.js";
import type { HydraAdmin, HydraDiscovery } from "../../hydra/hydra-admin.js";

const GATEWAY_CACHE_MS = 60_000;
const GATEWAY_TIMEOUT_MS = 3000;

/**
 * Builds the endpoint list shown to application owners.
 *
 * Prefers the discovery document served on the issuer URL (the OIDC gateway), which advertises
 * the /connect/* paths and the introspection endpoint. Hydra's own document only has native paths,
 * so it is the fallback when the gateway is not reachable from the API. The gateway document is
 * cached for a minute.
 */
export class GatewayOidcEndpointsProvider implements OidcEndpointsProvider {
  private gatewayCache: { at: number; issuer: string; value: HydraDiscovery | null } | null = null;

  constructor(private readonly hydra: Pick<HydraAdmin, "discovery">) {}

  async endpoints(): Promise<OidcEndpoints> {
    const hydra = await this.hydra.discovery();
    const d = (await this.gatewayDiscovery(hydra.issuer)) ?? hydra;
    return {
      issuer: d.issuer,
      authorizationEndpoint: d.authorization_endpoint,
      tokenEndpoint: d.token_endpoint,
      userinfoEndpoint: d.userinfo_endpoint,
      jwksUri: d.jwks_uri,
      endSessionEndpoint: d.end_session_endpoint,
      revocationEndpoint: d.revocation_endpoint,
      introspectionEndpoint: d.introspection_endpoint,
      // TEMPORARY: Hydra's own generated paths, shown next to the /connect/* ones during the transition.
      // Remove together with the "legacy" block in the portal once clients have moved.
      legacy: {
        authorizationEndpoint: hydra.authorization_endpoint,
        tokenEndpoint: hydra.token_endpoint,
        userinfoEndpoint: hydra.userinfo_endpoint,
        jwksUri: hydra.jwks_uri,
        endSessionEndpoint: hydra.end_session_endpoint,
        revocationEndpoint: hydra.revocation_endpoint,
      },
      introspectionNote: d.introspection_endpoint
        ? "POST application/x-www-form-urlencoded with `token`. The caller authenticates with an active access token as Authorization: Bearer."
        : "Token introspection is an administrative endpoint and is not exposed publicly. Resource servers should validate JWT access tokens against the JWKS or call introspection through a trusted gateway.",
      discoveryUrl: `${d.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
    };
  }

  private async gatewayDiscovery(issuer: string): Promise<HydraDiscovery | null> {
    const c = this.gatewayCache;
    if (c && c.issuer === issuer && Date.now() - c.at < GATEWAY_CACHE_MS) return c.value;
    let value: HydraDiscovery | null = null;
    try {
      const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      });
      if (res.ok) value = (await res.json()) as HydraDiscovery;
    } catch {
      value = null;
    }
    this.gatewayCache = { at: Date.now(), issuer, value };
    return value;
  }
}
