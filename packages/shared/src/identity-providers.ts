import { z } from "zod";
import { ENTRA_TENANCIES, PROFILE_CLAIMS, PROVIDER_STATUSES } from "./enums";
import { checkHttpsUrl } from "./redirect-uri";

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/;

/** Sovereign clouds Thermis knows about. Arbitrary authority hosts are not accepted. */
export const ENTRA_CLOUD_INSTANCES = [
  "https://login.microsoftonline.com",
  "https://login.microsoftonline.us",
  "https://login.partner.microsoftonline.cn",
] as const;

const httpsUrl = (allowLoopback = false) =>
  z
    .string()
    .trim()
    .max(2000)
    .refine((v) => checkHttpsUrl(v, allowLoopback).ok, "Must be an https URL");

/**
 * IdP URLs must be https. http://localhost is accepted by the schema so a local mock IdP can
 * be used in development; the server's SSRF guard is authoritative and only allows it when
 * ALLOW_INSECURE_DISCOVERY is enabled (which configuration validation forbids in production).
 */
const optionalHttpsUrl = z
  .string()
  .trim()
  .max(2000)
  .optional()
  .default("")
  .refine((v) => v === "" || checkHttpsUrl(v, true).ok, "Must be an https URL");

export const claimMappingSchema = z.object({
  sourceClaim: z.string().trim().min(1).max(200),
  targetClaim: z.enum(PROFILE_CLAIMS),
});

const scopesSchema = z
  .array(z.string().regex(/^[A-Za-z0-9_.:/-]{1,200}$/))
  .min(1)
  .max(30)
  .refine((s) => s.includes("openid"), "The 'openid' scope is required for OpenID Connect");

const common = {
  name: z.string().trim().min(3).max(100),
  slug: z.string().regex(SLUG_RE, "Lowercase letters, digits and hyphens").optional(),
  description: z.string().trim().max(1000).optional().default(""),
  tenant: z.string().trim().max(200).optional().default(""),
  status: z.enum(PROVIDER_STATUSES).default("DRAFT"),
  loginButtonLabel: z.string().trim().max(60).optional().default(""),
  displayOrder: z.number().int().min(0).max(1000).default(100),
  trustEmail: z.boolean().default(false),
  claimMappings: z.array(claimMappingSchema).max(20).default([]),
  /** Home-realm discovery: confirm the account exists (Microsoft Graph) before redirecting. */
  userLookupEnabled: z.boolean().default(false),
  /** Where "Forgot password" sends users of this provider (SSPR page or B2C reset user flow). */
  passwordResetUrl: optionalHttpsUrl,
  /** Where /Account/ChangePassword sends users of this provider (Duende ChangePasswordPolicy). */
  changePasswordUrl: optionalHttpsUrl,
};

/**
 * Client secret is write-only. On update, omit it (or send undefined) to keep the
 * stored secret; send a new value to replace it.
 */
const relyingParty = {
  clientId: z.string().trim().min(1).max(200),
  clientSecret: z.string().min(1).max(500).optional(),
  scopes: scopesSchema.default(["openid", "profile", "email"]),
};

export const genericOidcSchema = z.object({
  type: z.literal("GENERIC_OIDC"),
  ...common,
  ...relyingParty,
  tokenEndpointAuthMethod: z.enum(["client_secret_post", "client_secret_basic", "none"]).default("client_secret_post"),
  usePkce: z.boolean().default(true),
  responseType: z.literal("code").default("code"),
  /** Discovery mode: issuer + discovery URL. Manual mode: endpoints below. */
  mode: z.enum(["discovery", "manual"]).default("discovery"),
  discoveryUrl: optionalHttpsUrl,
  issuer: optionalHttpsUrl,
  authorizationEndpoint: optionalHttpsUrl,
  tokenEndpoint: optionalHttpsUrl,
  userinfoEndpoint: optionalHttpsUrl,
  jwksUri: optionalHttpsUrl,
  endSessionEndpoint: optionalHttpsUrl,
});

export const entraIdSchema = z.object({
  type: z.literal("ENTRA_ID"),
  ...common,
  ...relyingParty,
  // `organizations` is the multi-tenant work/school authority. `common` (which also admits
  // personal Microsoft accounts) is intentionally not accepted.
  tenantId: z
    .string()
    .trim()
    .refine(
      (v) => GUID_RE.test(v) || DOMAIN_RE.test(v) || v === "organizations",
      "Tenant ID must be a GUID, a verified domain, or 'organizations' for multi-tenant",
    ),
  tenancy: z.enum(ENTRA_TENANCIES).default("SINGLE_TENANT"),
  allowedTenantIds: z.array(z.string().regex(GUID_RE, "Tenant IDs must be GUIDs")).max(100).default([]),
  cloudInstance: z.enum(ENTRA_CLOUD_INSTANCES).default("https://login.microsoftonline.com"),
});

export const azureB2cSchema = z.object({
  type: z.literal("AZURE_AD_B2C"),
  ...common,
  ...relyingParty,
  tenantName: z.string().trim().regex(LABEL_RE, "Tenant name only, e.g. 'contoso' for contoso.onmicrosoft.com"),
  tenantId: z.string().trim().regex(GUID_RE, "Tenant ID must be a GUID"),
  policy: z
    .string()
    .trim()
    .regex(/^B2C_1A?_[A-Za-z0-9_-]{1,100}$/i, "Policy names start with B2C_1_ or B2C_1A_"),
  customDomain: z
    .string()
    .trim()
    .optional()
    .default("")
    .refine((v) => v === "" || DOMAIN_RE.test(v), "Invalid domain"),
});

export const entraExternalIdSchema = z.object({
  type: z.literal("ENTRA_EXTERNAL_ID"),
  ...common,
  ...relyingParty,
  tenantSubdomain: z.string().trim().regex(LABEL_RE, "Subdomain only, e.g. 'contoso' for contoso.ciamlogin.com"),
  tenantId: z.string().trim().regex(GUID_RE, "Tenant ID must be a GUID"),
  customDomain: z
    .string()
    .trim()
    .optional()
    .default("")
    .refine((v) => v === "" || DOMAIN_RE.test(v), "Invalid domain"),
});

export const localProviderSchema = z.object({
  type: z.literal("LOCAL"),
  ...common,
});

export const identityProviderInputSchema = z
  .discriminatedUnion("type", [genericOidcSchema, entraIdSchema, azureB2cSchema, entraExternalIdSchema, localProviderSchema])
  .superRefine((input, ctx) => {
    if (input.type === "GENERIC_OIDC") {
      if (input.mode === "discovery" && !input.discoveryUrl && !input.issuer) {
        ctx.addIssue({ code: "custom", path: ["discoveryUrl"], message: "Provide the issuer or discovery URL" });
      }
      if (input.mode === "manual") {
        for (const k of ["issuer", "authorizationEndpoint", "tokenEndpoint", "jwksUri"] as const) {
          if (!input[k]) ctx.addIssue({ code: "custom", path: [k], message: "Required in manual mode" });
        }
      }
    }
    if (input.type === "ENTRA_ID" && input.tenancy === "SINGLE_TENANT" && input.tenantId === "organizations") {
      ctx.addIssue({ code: "custom", path: ["tenantId"], message: "Use a tenant GUID or domain for single-tenant configurations" });
    }
    if (input.type === "ENTRA_ID" && input.tenancy === "MULTI_TENANT" && input.allowedTenantIds.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedTenantIds"],
        message: "Multi-tenant configurations must list the tenant IDs that are allowed to sign in",
      });
    }
    const targets = new Set<string>();
    input.claimMappings.forEach((m, i) => {
      if (targets.has(m.targetClaim))
        ctx.addIssue({ code: "custom", path: ["claimMappings", i, "targetClaim"], message: "Duplicate target claim" });
      targets.add(m.targetClaim);
    });
  });

export type IdentityProviderInput = z.input<typeof identityProviderInputSchema>;
export type IdentityProviderData = z.output<typeof identityProviderInputSchema>;

export const identityProviderUpdateSchema = z.object({
  version: z.number().int().positive(),
  provider: identityProviderInputSchema,
});

/** Discovery request used by the "Discover" button before saving. */
export const discoveryRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("GENERIC_OIDC"), discoveryUrl: optionalHttpsUrl, issuer: optionalHttpsUrl }),
  entraIdSchema.pick({ type: true, tenantId: true, tenancy: true, cloudInstance: true }),
  azureB2cSchema.pick({ type: true, tenantName: true, tenantId: true, policy: true, customDomain: true }),
  entraExternalIdSchema.pick({ type: true, tenantSubdomain: true, tenantId: true, customDomain: true }),
]);
export type DiscoveryRequest = z.input<typeof discoveryRequestSchema>;

export interface ProviderCheck {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail" | "skip";
  detail: string;
}

export interface DiscoveredMetadata {
  issuer: string;
  discoveryUrl: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string | null;
  jwksUri: string;
  endSessionEndpoint: string | null;
  scopesSupported: string[];
  responseTypesSupported: string[];
  codeChallengeMethodsSupported: string[];
  tokenEndpointAuthMethodsSupported: string[];
  idTokenSigningAlgValuesSupported: string[];
}

// ─────────────────────────── Home-realm discovery ───────────────────────────

/** Pragmatic e-mail check: one '@', a non-empty local part and a valid DNS domain. */
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?=.{3,253}$)([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

/** Normalised (lowercase) e-mail, or null when the input is not an e-mail address. */
export function normaliseEmail(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const email = input.trim().toLowerCase();
  return email.length <= 320 && EMAIL_RE.test(email) ? email : null;
}

/** The domain part of a normalised e-mail address. */
export const emailDomainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);

/** Provider types whose directory Thermis can query through Microsoft Graph. */
export const USER_LOOKUP_PROVIDER_TYPES = ["ENTRA_ID", "AZURE_AD_B2C", "ENTRA_EXTERNAL_ID"] as const;

export const emailDomainInputSchema = z.object({
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .transform((v) => v.replace(/^@/, ""))
    .refine((v) => DOMAIN_RE.test(v), "A domain such as ai.astra.co.id (without '@')"),
  providerId: z.string().uuid("Select an identity provider"),
  groupLabel: z.string().trim().max(50).optional().default(""),
  isActive: z.boolean().default(true),
  description: z.string().trim().max(500).optional().default(""),
});
export type EmailDomainInput = z.input<typeof emailDomainInputSchema>;
export type EmailDomainData = z.output<typeof emailDomainInputSchema>;

export { httpsUrl };
