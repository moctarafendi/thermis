import { z } from "zod";
import { ACCESS_TOKEN_STRATEGIES, PROFILE_CLAIMS, ROLE_KEYS, SCOPE_KINDS } from "./enums";
import { SCOPE_NAME_RE, TTL_LIMITS } from "./applications";

// ─── Scopes / API resources / permissions ───

export const scopeInputSchema = z
  .object({
    name: z.string().regex(SCOPE_NAME_RE, "Lowercase, digits and . _ : - (e.g. customer.read)"),
    displayName: z.string().trim().min(2).max(100),
    description: z.string().trim().max(500).optional().default(""),
    kind: z.enum(SCOPE_KINDS),
    apiResourceId: z.string().uuid().nullable().optional(),
    claims: z.array(z.enum(PROFILE_CLAIMS)).max(20).default([]),
    showInConsent: z.boolean().default(true),
  })
  .superRefine((s, ctx) => {
    if (s.kind === "RESOURCE" && !s.apiResourceId) {
      ctx.addIssue({ code: "custom", path: ["apiResourceId"], message: "Resource scopes belong to an API resource" });
    }
    if (s.kind === "RESOURCE" && s.claims.length) {
      ctx.addIssue({ code: "custom", path: ["claims"], message: "Only identity scopes release user claims" });
    }
  });
export type ScopeInput = z.input<typeof scopeInputSchema>;

export const apiResourceInputSchema = z.object({
  name: z.string().trim().min(2).max(100),
  audience: z
    .string()
    .trim()
    .min(3)
    .max(300)
    .regex(/^(https:\/\/[^\s#]+|api:\/\/[^\s#]+|urn:[a-z0-9][a-z0-9-]{0,31}:[^\s#]+)$/i, "Use an https://, api:// or urn: identifier"),
  description: z.string().trim().max(500).optional().default(""),
  enabled: z.boolean().default(true),
});
export type ApiResourceInput = z.input<typeof apiResourceInputSchema>;

export const permissionInputSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_.:-]{1,99}$/, "e.g. refund:approve"),
  description: z.string().trim().max(500).optional().default(""),
});

export const applicationPermissionsSchema = z.object({
  permissionIds: z.array(z.string().uuid()).max(200),
});

// ─── Token policies ───

export const tokenPolicyInputSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).optional().default(""),
  accessTokenTtl: z.number().int().min(TTL_LIMITS.accessTokenTtl.min).max(TTL_LIMITS.accessTokenTtl.max),
  idTokenTtl: z.number().int().min(TTL_LIMITS.idTokenTtl.min).max(TTL_LIMITS.idTokenTtl.max),
  refreshTokenTtl: z.number().int().min(TTL_LIMITS.refreshTokenTtl.min).max(TTL_LIMITS.refreshTokenTtl.max),
  clientCredentialsTtl: z.number().int().min(TTL_LIMITS.clientCredentialsTtl.min).max(TTL_LIMITS.clientCredentialsTtl.max),
  issueRefreshToken: z.boolean().default(true),
  accessTokenStrategy: z.enum(ACCESS_TOKEN_STRATEGIES).default("opaque"),
});
export type TokenPolicyInput = z.input<typeof tokenPolicyInputSchema>;

// ─── Token & session operations ───

export const introspectSchema = z.object({
  token: z.string().min(10).max(8192),
  scope: z.string().max(500).optional(),
});

export const revokeSubjectSessionsSchema = z.object({
  subject: z.string().trim().min(1).max(200),
  clientId: z.string().trim().max(200).optional(),
  revokeLoginSessions: z.boolean().default(true),
});

export const rotateKeySchema = z.object({
  set: z.enum(["hydra.openid.id-token", "hydra.jwt.access-token"]),
  alg: z.enum(["RS256", "ES256"]).default("RS256"),
});

// ─── Administrators ───

export const administratorInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  displayName: z.string().trim().min(2).max(100),
  roles: z.array(z.enum(ROLE_KEYS)).min(1),
});

export const administratorUpdateSchema = z.object({
  displayName: z.string().trim().min(2).max(100).optional(),
  roles: z.array(z.enum(ROLE_KEYS)).min(1).optional(),
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
});

export const localAccountInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  displayName: z.string().trim().min(2).max(100),
  password: z
    .string()
    .min(14, "At least 14 characters")
    .max(256)
    .refine((p) => /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p), "Use upper- and lower-case letters and digits"),
});

export const auditQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  action: z.string().max(100).optional(),
  targetType: z.string().max(50).optional(),
  targetId: z.string().max(100).optional(),
  actorId: z.string().max(100).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const signInEventsQuerySchema = z.object({
  outcome: z.enum(["all", "success", "failure", "rejected"]).default("all"),
  q: z.string().trim().max(100).optional(),
  hours: z.coerce.number().int().min(1).max(168).default(24),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const tokenUsageQuerySchema = z.object({
  hours: z.coerce.number().int().min(1).max(168).default(24),
});
