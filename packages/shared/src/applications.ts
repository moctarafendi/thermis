import { z } from "zod";
import {
  ACCESS_TOKEN_STRATEGIES,
  APPLICATION_TYPES,
  AUTH_METHODS,
  CLAIM_SOURCES,
  CLAIM_TARGETS,
  ENVIRONMENTS,
  GRANT_TYPES,
  JWT_SIGNING_ALGS,
  RESERVED_CLAIMS,
  SAML_ATTRIBUTE_CLAIMS,
  SAML_NAMEID_FORMATS,
  type ApplicationType,
  type AuthMethod,
  type GrantType,
} from "./enums";
import { checkCorsOrigin, checkHttpsUrl, checkRedirectUri } from "./redirect-uri";

export const SCOPE_NAME_RE = /^[a-z][a-z0-9_.:-]{0,99}$/;
const CLAIM_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$/;

const MIN = 60;
const DAY = 86_400;

export const TTL_LIMITS = {
  accessTokenTtl: { min: 5 * MIN, max: DAY },
  idTokenTtl: { min: 5 * MIN, max: DAY },
  refreshTokenTtl: { min: 60 * MIN, max: 365 * DAY },
  clientCredentialsTtl: { min: 5 * MIN, max: DAY },
} as const;

const ttl = (k: keyof typeof TTL_LIMITS) => z.number().int().min(TTL_LIMITS[k].min).max(TTL_LIMITS[k].max);

// ─── Profiles: which grant types / auth methods each application type may use ───

export interface ApplicationProfile {
  clientType: "PUBLIC" | "CONFIDENTIAL";
  authMethods: readonly AuthMethod[];
  grantTypes: readonly GrantType[];
  requiredGrant: GrantType;
  /** "managed": set by Thermis itself (SAML applications: the bridge's callback). */
  redirectUris: "required" | "forbidden" | "managed";
  corsAllowed: boolean;
  pkce: "always" | "configurable" | "n/a";
}

export const APPLICATION_PROFILES: Record<ApplicationType, ApplicationProfile> = {
  WEB: {
    clientType: "CONFIDENTIAL",
    authMethods: ["client_secret_basic", "client_secret_post", "private_key_jwt"],
    grantTypes: ["authorization_code", "refresh_token"],
    requiredGrant: "authorization_code",
    redirectUris: "required",
    corsAllowed: true,
    pkce: "configurable",
  },
  SPA: {
    clientType: "PUBLIC",
    authMethods: ["none"],
    grantTypes: ["authorization_code", "refresh_token"],
    requiredGrant: "authorization_code",
    redirectUris: "required",
    corsAllowed: true,
    pkce: "always",
  },
  NATIVE: {
    clientType: "PUBLIC",
    authMethods: ["none"],
    grantTypes: ["authorization_code", "refresh_token"],
    requiredGrant: "authorization_code",
    redirectUris: "required",
    corsAllowed: false,
    pkce: "always",
  },
  M2M: {
    clientType: "CONFIDENTIAL",
    authMethods: ["client_secret_basic", "client_secret_post", "private_key_jwt"],
    grantTypes: ["client_credentials"],
    requiredGrant: "client_credentials",
    redirectUris: "forbidden",
    corsAllowed: false,
    pkce: "n/a",
  },
  // A SAML service provider signs in through the SAML bridge (tools/saml-bridge). Its OAuth client is
  // the bridge's client for this application and is configured by Thermis, not by the administrator:
  // private_key_jwt with the bridge's JWKS, redirect URI = the bridge's callback.
  SAML: {
    clientType: "CONFIDENTIAL",
    authMethods: ["private_key_jwt"],
    grantTypes: ["authorization_code"],
    requiredGrant: "authorization_code",
    redirectUris: "managed",
    corsAllowed: false,
    pkce: "always",
  },
};

export const defaultsForType = (type: ApplicationType) => {
  const p = APPLICATION_PROFILES[type];
  return {
    tokenEndpointAuthMethod: p.authMethods[0]!,
    grantTypes:
      type === "M2M" ? ["client_credentials"] : type === "SAML" ? ["authorization_code"] : ["authorization_code", "refresh_token"],
    requirePkce: p.pkce !== "n/a",
    scopes: type === "M2M" ? [] : type === "SAML" ? ["openid", "profile", "email"] : ["openid", "profile", "email", "offline_access"],
  };
};

// ─── Section schemas (one per wizard step) ───

export const generalSchema = z.object({
  name: z.string().trim().min(3).max(100),
  description: z.string().trim().max(1000).optional().default(""),
  type: z.enum(APPLICATION_TYPES),
  owner: z.string().trim().min(2).max(200),
  businessDomain: z.string().trim().min(2).max(100),
  environment: z.enum(ENVIRONMENTS),
  logoUrl: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .default("")
    .refine((v) => v === "" || checkHttpsUrl(v).ok, "Logo URL must use https"),
});

const jwkPublic = z
  .object({ kty: z.enum(["RSA", "EC"]), kid: z.string().min(1) })
  .passthrough()
  .refine((k) => !["d", "p", "q", "dp", "dq", "qi", "k"].some((f) => f in k), "JWKS must contain public keys only");

export const oauthSchema = z.object({
  tokenEndpointAuthMethod: z.enum(AUTH_METHODS),
  tokenEndpointAuthSigningAlg: z.enum(JWT_SIGNING_ALGS).optional(),
  jwksUri: z.string().trim().max(2000).optional().default(""),
  jwks: z.object({ keys: z.array(jwkPublic).min(1).max(10) }).optional(),
  grantTypes: z.array(z.enum(GRANT_TYPES)).min(1),
  redirectUris: z.array(z.string()).max(50).default([]),
  postLogoutRedirectUris: z.array(z.string()).max(50).default([]),
  allowedCorsOrigins: z.array(z.string()).max(50).default([]),
  scopes: z.array(z.string().regex(SCOPE_NAME_RE, "Invalid scope name")).max(100).default([]),
  /** ApiResource ids whose audience values the client may request. */
  audiences: z.array(z.string().uuid()).max(50).default([]),
  requireConsent: z.boolean().default(true),
  requirePkce: z.boolean().default(true),
});

export const identityProvidersSchema = z.object({
  providerIds: z.array(z.string().uuid()).max(20).default([]),
  defaultProviderId: z.string().uuid().optional(),
  /** E-mail addresses whose domain is not registered go to this provider (instead of local accounts). */
  unknownDomainProviderId: z.string().uuid().optional(),
});

export const claimSchema = z.object({
  claimName: z
    .string()
    .regex(CLAIM_NAME_RE, "Invalid claim name")
    .refine((n) => !RESERVED_CLAIMS.has(n), "This claim name is reserved"),
  source: z.enum(CLAIM_SOURCES),
  value: z.string().min(1).max(500),
  target: z.enum(CLAIM_TARGETS).default("BOTH"),
});

export const tokenSchema = z.object({
  tokenPolicyId: z.string().uuid().optional(),
  accessTokenTtl: ttl("accessTokenTtl").optional(),
  idTokenTtl: ttl("idTokenTtl").optional(),
  refreshTokenTtl: ttl("refreshTokenTtl").optional(),
  issueRefreshToken: z.boolean().optional(),
  accessTokenStrategy: z.enum(ACCESS_TOKEN_STRATEGIES).optional(),
  claims: z.array(claimSchema).max(30).default([]),
});

// SAML attribute names are often URIs (http://schemas.xmlsoap.org/ws/2005/05/identity/claims/...).
const SAML_ATTRIBUTE_NAME_RE = /^[^\s<>"&']{1,256}$/;

export const DEFAULT_SAML_ATTRIBUTES = [
  { name: "email", claim: "email" },
  { name: "name", claim: "name" },
  { name: "given_name", claim: "given_name" },
  { name: "family_name", claim: "family_name" },
] as const;

/** Service provider settings of a SAML application (read by the SAML bridge). */
export const samlSchema = z.object({
  /** The SP's metadata XML (EntityDescriptor with an SPSSODescriptor). entityID and ACS come from it. */
  metadataXml: z.string().trim().min(1, "Paste or upload the service provider's metadata").max(200_000),
  nameIdFormat: z.enum(SAML_NAMEID_FORMATS).default("emailAddress"),
  attributes: z
    .array(
      z.object({ name: z.string().trim().regex(SAML_ATTRIBUTE_NAME_RE, "Invalid attribute name"), claim: z.enum(SAML_ATTRIBUTE_CLAIMS) }),
    )
    .max(30)
    .default([...DEFAULT_SAML_ATTRIBUTES]),
  /** Reject AuthnRequests that are not signed with a certificate from the SP metadata. */
  requireSignedAuthnRequests: z.boolean().default(true),
  /** Sign the whole Response as well as the assertion. */
  signResponse: z.boolean().default(true),
});
export type SamlSettings = z.output<typeof samlSchema>;

const applicationBase = z.object({
  general: generalSchema,
  oauth: oauthSchema,
  identityProviders: identityProvidersSchema.default({ providerIds: [] }),
  token: tokenSchema.default({ claims: [] }),
  /** Required for SAML applications, not allowed for the others. */
  saml: samlSchema.optional(),
});

type ApplicationBase = z.infer<typeof applicationBase>;

/**
 * Cross-field rules that depend on the application type. Shared by the portal wizard
 * (instant feedback) and the API (authoritative enforcement).
 */
export function validateApplicationProfile(input: ApplicationBase, ctx: z.RefinementCtx): void {
  const { general, oauth, identityProviders, token } = input;
  const profile = APPLICATION_PROFILES[general.type];
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });

  const userFacing = general.type !== "M2M";
  if (general.type === "SAML") {
    // The OAuth client of a SAML application is configured by Thermis (APPLICATION_PROFILES.SAML).
    if (!input.saml) issue(["saml"], "SAML settings are required for a SAML application");
    const names = new Set<string>();
    input.saml?.attributes.forEach((a, i) => {
      if (names.has(a.name)) issue(["saml", "attributes", i, "name"], "Duplicate attribute");
      names.add(a.name);
    });
  } else {
    if (input.saml) issue(["saml"], "SAML settings are only used by SAML applications");
    if (!profile.authMethods.includes(oauth.tokenEndpointAuthMethod)) {
      issue(
        ["oauth", "tokenEndpointAuthMethod"],
        profile.clientType === "PUBLIC"
          ? "Public clients (SPA / native) must not use a client secret; use 'none' with PKCE"
          : `Not allowed for this application type`,
      );
    }

    for (const g of oauth.grantTypes) {
      if (!profile.grantTypes.includes(g)) issue(["oauth", "grantTypes"], `Grant type '${g}' is not allowed for this application type`);
    }
    if (!oauth.grantTypes.includes(profile.requiredGrant)) {
      issue(["oauth", "grantTypes"], `Grant type '${profile.requiredGrant}' is required for this application type`);
    }
    if (new Set(oauth.grantTypes).size !== oauth.grantTypes.length) issue(["oauth", "grantTypes"], "Duplicate grant types");

    if (profile.pkce === "always" && !oauth.requirePkce) {
      issue(["oauth", "requirePkce"], "PKCE is mandatory for public clients");
    }

    if (oauth.tokenEndpointAuthMethod === "private_key_jwt") {
      const hasUri = oauth.jwksUri !== "";
      if (hasUri === Boolean(oauth.jwks)) issue(["oauth", "jwksUri"], "Provide exactly one of a JWKS URI or an inline public JWKS");
      if (hasUri && !checkHttpsUrl(oauth.jwksUri).ok) issue(["oauth", "jwksUri"], "JWKS URI must use https");
      if (!oauth.tokenEndpointAuthSigningAlg)
        issue(["oauth", "tokenEndpointAuthSigningAlg"], "Signing algorithm is required for private_key_jwt");
    } else if (oauth.jwksUri || oauth.jwks) {
      issue(["oauth", "jwksUri"], "JWKS is only used with private_key_jwt");
    }

    if (profile.redirectUris === "required" && oauth.redirectUris.length === 0) {
      issue(["oauth", "redirectUris"], "At least one redirect URI is required");
    }
    if (profile.redirectUris === "forbidden") {
      if (oauth.redirectUris.length) issue(["oauth", "redirectUris"], "Machine-to-machine applications have no redirect URIs");
      if (oauth.postLogoutRedirectUris.length)
        issue(["oauth", "postLogoutRedirectUris"], "Machine-to-machine applications have no logout URIs");
      if (identityProviders.providerIds.length)
        issue(["identityProviders", "providerIds"], "Machine-to-machine applications do not sign users in");
    }
    const checkList = (key: "redirectUris" | "postLogoutRedirectUris") => {
      const seen = new Set<string>();
      oauth[key].forEach((u, i) => {
        const r = checkRedirectUri(u, general.type, general.environment);
        if (!r.ok) issue(["oauth", key, i], r.reason!);
        if (seen.has(u)) issue(["oauth", key, i], "Duplicate URI");
        seen.add(u);
      });
    };
    checkList("redirectUris");
    checkList("postLogoutRedirectUris");

    if (!profile.corsAllowed && oauth.allowedCorsOrigins.length) {
      issue(["oauth", "allowedCorsOrigins"], "CORS origins are only available for web and single page applications");
    }
    oauth.allowedCorsOrigins.forEach((o, i) => {
      const r = checkCorsOrigin(o, general.environment);
      if (!r.ok) issue(["oauth", "allowedCorsOrigins", i], r.reason!);
    });

    if (new Set(oauth.scopes).size !== oauth.scopes.length) issue(["oauth", "scopes"], "Duplicate scopes");
    if (userFacing && !oauth.scopes.includes("openid")) {
      issue(["oauth", "scopes"], "User-facing applications must allow the 'openid' scope");
    }
    if (!userFacing && ["openid", "profile", "email", "offline_access"].some((s) => oauth.scopes.includes(s))) {
      issue(["oauth", "scopes"], "Machine-to-machine applications cannot request user identity scopes");
    }
    // Hydra only issues refresh tokens when `offline_access` (or `offline`) is granted.
    const wantsRefresh = oauth.grantTypes.includes("refresh_token");
    if (wantsRefresh && !oauth.scopes.includes("offline_access")) {
      issue(["oauth", "scopes"], "The refresh_token grant requires the 'offline_access' scope");
    }
    if (token.issueRefreshToken === true && !wantsRefresh) {
      issue(["token", "issueRefreshToken"], "Enable the refresh_token grant to issue refresh tokens");
    }
  }

  if (identityProviders.defaultProviderId && !identityProviders.providerIds.includes(identityProviders.defaultProviderId)) {
    issue(["identityProviders", "defaultProviderId"], "Default provider must be one of the assigned providers");
  }
  if (identityProviders.unknownDomainProviderId && !identityProviders.providerIds.includes(identityProviders.unknownDomainProviderId)) {
    issue(["identityProviders", "unknownDomainProviderId"], "Unknown-domain provider must be one of the assigned providers");
  }
  if (userFacing && identityProviders.providerIds.length === 0) {
    issue(["identityProviders", "providerIds"], "Assign at least one identity provider");
  }

  const claimNames = new Set<string>();
  token.claims.forEach((c, i) => {
    if (claimNames.has(c.claimName)) issue(["token", "claims", i, "claimName"], "Duplicate claim");
    claimNames.add(c.claimName);
    if (!userFacing && c.source === "USER_CLAIM") issue(["token", "claims", i, "source"], "Machine-to-machine tokens have no user");
  });
}

export const applicationInputSchema = applicationBase.superRefine(validateApplicationProfile);
export type ApplicationInput = z.input<typeof applicationInputSchema>;
export type ApplicationData = z.output<typeof applicationInputSchema>;

export const applicationUpdateSchema = applicationBase
  .extend({ version: z.number().int().positive() })
  .superRefine(validateApplicationProfile);
export type ApplicationUpdateInput = z.input<typeof applicationUpdateSchema>;

export const applicationListQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  type: z.enum(APPLICATION_TYPES).optional(),
  status: z.enum(["PROVISIONING", "ACTIVE", "DISABLED", "FAILED"]).optional(),
  environment: z.enum(ENVIRONMENTS).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.enum(["name", "createdAt", "updatedAt"]).default("createdAt"),
  order: z.enum(["asc", "desc"]).default("desc"),
});

export const disableSchema = z.object({ reason: z.string().trim().max(500).optional() });
