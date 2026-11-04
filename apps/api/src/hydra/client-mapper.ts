import { createHash } from "node:crypto";
import { APPLICATION_PROFILES, type ApplicationData } from "@thermis/shared";
import type { OAuth2Client, OAuth2ClientTokenLifespans } from "./hydra-admin.js";

export interface EffectiveTokenSettings {
  accessTokenTtl: number;
  idTokenTtl: number;
  refreshTokenTtl: number;
  clientCredentialsTtl: number;
  issueRefreshToken: boolean;
  accessTokenStrategy: "opaque" | "jwt";
}

export interface DesiredClientInput {
  applicationId: string;
  data: ApplicationData;
  audienceValues: string[];
  token: EffectiveTokenSettings;
}

export const THERMIS_METADATA_KEY = "thermis";

/** Builds the Hydra client document for an application (never includes a secret). */
export function buildHydraClient({ applicationId, data, audienceValues, token }: DesiredClientInput): OAuth2Client {
  const { general, oauth } = data;
  const profile = APPLICATION_PROFILES[general.type];
  const grantTypes = oauth.grantTypes.filter((g) => g !== "refresh_token" || token.issueRefreshToken);
  const userFacing = profile.requiredGrant === "authorization_code";

  const client: OAuth2Client = {
    client_name: general.name,
    owner: general.owner,
    ...(general.logoUrl ? { logo_uri: general.logoUrl } : {}),
    token_endpoint_auth_method: oauth.tokenEndpointAuthMethod,
    grant_types: grantTypes,
    response_types: userFacing ? ["code"] : [],
    redirect_uris: oauth.redirectUris,
    post_logout_redirect_uris: oauth.postLogoutRedirectUris,
    allowed_cors_origins: oauth.allowedCorsOrigins,
    scope: oauth.scopes.join(" "),
    audience: audienceValues,
    skip_consent: !oauth.requireConsent,
    access_token_strategy: token.accessTokenStrategy,
    subject_type: "public",
    metadata: {
      [THERMIS_METADATA_KEY]: {
        managed: true,
        applicationId,
        type: general.type,
        environment: general.environment,
        businessDomain: general.businessDomain,
      },
    },
  };
  if (oauth.tokenEndpointAuthMethod === "private_key_jwt") {
    client.token_endpoint_auth_signing_alg = oauth.tokenEndpointAuthSigningAlg;
    if (oauth.jwksUri) client.jwks_uri = oauth.jwksUri;
    if (oauth.jwks) client.jwks = oauth.jwks as unknown as OAuth2Client["jwks"];
  }
  return client;
}

const secs = (n: number) => `${n}s`;

export function buildLifespans(token: EffectiveTokenSettings): OAuth2ClientTokenLifespans {
  return {
    authorization_code_grant_access_token_lifespan: secs(token.accessTokenTtl),
    authorization_code_grant_id_token_lifespan: secs(token.idTokenTtl),
    authorization_code_grant_refresh_token_lifespan: secs(token.refreshTokenTtl),
    refresh_token_grant_access_token_lifespan: secs(token.accessTokenTtl),
    refresh_token_grant_id_token_lifespan: secs(token.idTokenTtl),
    refresh_token_grant_refresh_token_lifespan: secs(token.refreshTokenTtl),
    client_credentials_grant_access_token_lifespan: secs(token.clientCredentialsTtl),
  };
}

/** Parses Go-style durations ("1h0m0s", "3600s", "90m") into seconds. */
export function parseGoDuration(value: string | undefined | null): number | null {
  if (!value) return null;
  const re = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
  const factor: Record<string, number> = { ns: 1e-9, us: 1e-6, "µs": 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };
  let total = 0;
  let matched = false;
  for (const m of value.matchAll(re)) {
    matched = true;
    total += Number(m[1]) * factor[m[2]!]!;
  }
  return matched ? Math.round(total) : null;
}

const LIFESPAN_FIELDS = [
  "authorization_code_grant_access_token_lifespan",
  "authorization_code_grant_id_token_lifespan",
  "authorization_code_grant_refresh_token_lifespan",
  "refresh_token_grant_access_token_lifespan",
  "refresh_token_grant_id_token_lifespan",
  "refresh_token_grant_refresh_token_lifespan",
  "client_credentials_grant_access_token_lifespan",
] as const;

const sorted = (a: string[] | undefined) => [...(a ?? [])].sort();

/**
 * Canonical, secret-free projection of the protocol-relevant fields of a Hydra
 * client. Used for drift detection and configuration history.
 */
export function canonicalClient(c: OAuth2Client): Record<string, unknown> {
  const lifespans: Record<string, number | null> = {};
  for (const f of LIFESPAN_FIELDS) lifespans[f] = parseGoDuration(c[f]);
  return {
    client_name: c.client_name ?? "",
    owner: c.owner ?? "",
    logo_uri: c.logo_uri ?? "",
    token_endpoint_auth_method: c.token_endpoint_auth_method ?? "",
    token_endpoint_auth_signing_alg: c.token_endpoint_auth_signing_alg ?? "",
    jwks_uri: c.jwks_uri ?? "",
    jwks_kids: sorted((c.jwks?.keys ?? []).map((k) => k.kid)),
    grant_types: sorted(c.grant_types),
    redirect_uris: sorted(c.redirect_uris),
    post_logout_redirect_uris: sorted(c.post_logout_redirect_uris),
    allowed_cors_origins: sorted(c.allowed_cors_origins),
    scope: sorted((c.scope ?? "").split(" ").filter(Boolean)),
    audience: sorted(c.audience),
    skip_consent: !!c.skip_consent,
    access_token_strategy: c.access_token_strategy ?? "",
    lifespans,
    thermis: (c.metadata as Record<string, unknown> | undefined)?.[THERMIS_METADATA_KEY] ?? null,
  };
}

export function hashClient(c: OAuth2Client): string {
  return createHash("sha256").update(stableStringify(canonicalClient(c))).digest("hex");
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Lists human-readable differences between desired and actual Hydra state. */
export function describeDrift(expected: OAuth2Client, actual: OAuth2Client): string[] {
  const a = canonicalClient(expected);
  const b = canonicalClient(actual);
  return Object.keys(a).filter((k) => stableStringify(a[k]) !== stableStringify(b[k]));
}
