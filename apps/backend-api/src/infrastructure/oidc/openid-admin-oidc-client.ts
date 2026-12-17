// The portal's OAuth client at Hydra, implemented with openid-client.
import { randomBytes } from "node:crypto";
import * as oidc from "openid-client";
import type { AdminOidcClient } from "../../application/auth/ports.js";
import type { HydraDiscovery } from "../../hydra/hydra-admin.js";
import { backchannelUrl } from "./backchannel-url.js";

export interface AdminOidcClientOptions {
  clientId: string;
  clientSecret: string;
  /** `${PORTAL_ORIGIN}/api/auth/callback` */
  redirectUri: string;
  /** Where this service reaches Hydra public directly (may differ from the public issuer). */
  hydraPublicUrl: string;
  /** Allows http:// endpoints: see backchannelAllowsHttp. */
  allowInsecure: boolean;
}

/**
 * The only endpoints this client calls (token and JWKS) are rewritten to HYDRA_PUBLIC_URL, so plain
 * http is allowed exactly when that address is http: Hydra inside the compose network
 * (http://hydra:4446) or a local Hydra. NODE_ENV plays no part, so the api can run as production.
 */
export function backchannelAllowsHttp(hydraPublicUrl: string): boolean {
  return new URL(hydraPublicUrl).protocol === "http:";
}

/** Discovery is re-read at most every five minutes. */
const CONFIG_TTL_MS = 5 * 60_000;

export class OpenIdAdminOidcClient implements AdminOidcClient {
  private config: { at: number; value: oidc.Configuration } | null = null;

  constructor(
    private readonly hydra: { discovery(): Promise<HydraDiscovery> },
    private readonly options: AdminOidcClientOptions,
  ) {}

  private async configuration(): Promise<oidc.Configuration> {
    if (this.config && Date.now() - this.config.at < CONFIG_TTL_MS) return this.config.value;
    const meta = await this.hydra.discovery();
    // Browsers use the public issuer; this service may reach Hydra on a different (cluster-internal)
    // address. Back-channel endpoints are rewritten to HYDRA_PUBLIC_URL (dropping the issuer's public
    // path prefix, e.g. /oidc) while the issuer used for ID token validation stays unchanged.
    const backchannel = (u: string) => backchannelUrl(u, meta.issuer, this.options.hydraPublicUrl);
    const value = new oidc.Configuration(
      {
        ...(meta as unknown as oidc.ServerMetadata),
        token_endpoint: backchannel(meta.token_endpoint),
        jwks_uri: backchannel(meta.jwks_uri),
      },
      this.options.clientId,
      undefined,
      oidc.ClientSecretBasic(this.options.clientSecret),
    );
    if (this.options.allowInsecure) oidc.allowInsecureRequests(value);
    this.config = { at: Date.now(), value };
    return value;
  }

  async beginLogin() {
    const cfg = await this.configuration();
    const state = randomBytes(24).toString("base64url");
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const nonce = oidc.randomNonce();
    const url = oidc.buildAuthorizationUrl(cfg, {
      redirect_uri: this.options.redirectUri,
      scope: "openid profile email",
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: "S256",
    });
    return { url: url.href, state, codeVerifier, nonce };
  }

  async completeLogin(callbackUrl: URL, tx: { state: string; codeVerifier: string; nonce: string }) {
    const tokens = await oidc.authorizationCodeGrant(await this.configuration(), callbackUrl, {
      pkceCodeVerifier: tx.codeVerifier,
      expectedState: tx.state,
      expectedNonce: tx.nonce,
      idTokenExpected: true,
    });
    return tokens.claims()!;
  }

  async endSessionUrl(): Promise<string> {
    return (await this.hydra.discovery()).end_session_endpoint;
  }
}
