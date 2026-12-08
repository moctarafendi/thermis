// String-literal mirrors of the database enums, shared by the API and the portal.

export const APPLICATION_TYPES = ["WEB", "SPA", "NATIVE", "M2M", "SAML"] as const;
export type ApplicationType = (typeof APPLICATION_TYPES)[number];

export const APPLICATION_TYPE_LABELS: Record<ApplicationType, string> = {
  WEB: "Web Application",
  SPA: "Single Page Application",
  NATIVE: "Native / Mobile Application",
  M2M: "Machine-to-Machine Application",
  SAML: "SAML 2.0 Application",
};

export const ENVIRONMENTS = ["DEVELOPMENT", "UAT", "PRODUCTION"] as const;
export type DeploymentEnvironment = (typeof ENVIRONMENTS)[number];

export const APPLICATION_STATUSES = ["PROVISIONING", "ACTIVE", "DISABLED", "FAILED"] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

/** Grant types Thermis exposes. Hydra supports more; only these are offered by policy. */
export const GRANT_TYPES = ["authorization_code", "refresh_token", "client_credentials"] as const;
export type GrantType = (typeof GRANT_TYPES)[number];

export const GRANT_TYPE_LABELS: Record<GrantType, string> = {
  authorization_code: "Authorization Code",
  refresh_token: "Refresh Token",
  client_credentials: "Client Credentials",
};

/** Hydra `token_endpoint_auth_method` values supported by Thermis. */
export const AUTH_METHODS = [
  "client_secret_basic",
  "client_secret_post",
  "private_key_jwt",
  "none",
] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];

export const AUTH_METHOD_LABELS: Record<AuthMethod, string> = {
  client_secret_basic: "Client secret (HTTP Basic)",
  client_secret_post: "Client secret (POST body)",
  private_key_jwt: "Private key JWT",
  none: "None (public client)",
};

export const JWT_SIGNING_ALGS = ["RS256", "PS256", "ES256"] as const;

export const ACCESS_TOKEN_STRATEGIES = ["opaque", "jwt"] as const;
export type AccessTokenStrategy = (typeof ACCESS_TOKEN_STRATEGIES)[number];

export const PROVIDER_TYPES = [
  "ENTRA_ID",
  "AZURE_AD_B2C",
  "ENTRA_EXTERNAL_ID",
  "GENERIC_OIDC",
  "LOCAL",
] as const;
export type IdentityProviderType = (typeof PROVIDER_TYPES)[number];

export const PROVIDER_TYPE_LABELS: Record<IdentityProviderType, string> = {
  ENTRA_ID: "Microsoft Entra ID (Workforce)",
  AZURE_AD_B2C: "Azure AD B2C",
  ENTRA_EXTERNAL_ID: "Microsoft Entra External ID",
  GENERIC_OIDC: "Generic OpenID Connect",
  LOCAL: "Local Identity",
};

export const PROVIDER_STATUSES = ["DRAFT", "ACTIVE", "DISABLED"] as const;
export type ProviderStatus = (typeof PROVIDER_STATUSES)[number];

export const HEALTH_STATUSES = ["UNKNOWN", "HEALTHY", "DEGRADED", "UNHEALTHY"] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

export const ENTRA_TENANCIES = ["SINGLE_TENANT", "MULTI_TENANT"] as const;
export type EntraTenancy = (typeof ENTRA_TENANCIES)[number];

export const SCOPE_KINDS = ["IDENTITY", "RESOURCE"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export const CLAIM_SOURCES = ["STATIC", "USER_CLAIM"] as const;
export const CLAIM_TARGETS = ["ID_TOKEN", "ACCESS_TOKEN", "BOTH"] as const;

/** Claims a custom claim definition may never overwrite. */
export const RESERVED_CLAIMS = new Set([
  "iss", "sub", "aud", "exp", "nbf", "iat", "jti", "azp", "nonce", "auth_time", "acr", "amr",
  "at_hash", "c_hash", "sid", "client_id", "scp", "scope", "ext", "token_use", "permissions",
]);

/** Standard user-profile claims produced by provider claim mapping. */
export const PROFILE_CLAIMS = [
  "email",
  "email_verified",
  "name",
  "given_name",
  "family_name",
  "preferred_username",
  "groups",
  "roles",
] as const;

/** NameID formats the SAML bridge can issue (short names; the bridge maps them to the SAML URNs). */
export const SAML_NAMEID_FORMATS = ["emailAddress", "persistent", "unspecified"] as const;
export type SamlNameIdFormat = (typeof SAML_NAMEID_FORMATS)[number];

export const SAML_NAMEID_FORMAT_LABELS: Record<SamlNameIdFormat, string> = {
  emailAddress: "Email address",
  persistent: "Persistent (Thermis subject)",
  unspecified: "Unspecified (email, else subject)",
};

/** User claims a SAML attribute can be filled from (userinfo / ID token of the bridge). */
export const SAML_ATTRIBUTE_CLAIMS = ["sub", ...PROFILE_CLAIMS] as const;
export type SamlAttributeClaim = (typeof SAML_ATTRIBUTE_CLAIMS)[number];

export const ROLE_KEYS = ["SUPER_ADMIN", "IDENTITY_ADMIN", "APPLICATION_ADMIN", "AUDITOR"] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];

export const PERMISSIONS = [
  "dashboard:read",
  "applications:read",
  "applications:write",
  "applications:credentials",
  "applications:delete",
  "identity-providers:read",
  "identity-providers:write",
  "scopes:read",
  "scopes:write",
  "tokens:read",
  "tokens:manage",
  "audit:read",
  "administrators:read",
  "administrators:manage",
  "system:reconcile",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ_ALL: Permission[] = PERMISSIONS.filter((p) => p.endsWith(":read"));

export const ROLE_DEFINITIONS: Record<RoleKey, { name: string; description: string; permissions: Permission[] }> = {
  SUPER_ADMIN: {
    name: "Super Administrator",
    description: "Full control of the platform including administrators and reconciliation.",
    permissions: [...PERMISSIONS],
  },
  IDENTITY_ADMIN: {
    name: "Identity Administrator",
    description: "Manages identity providers, scopes, API resources and token security.",
    permissions: [
      ...READ_ALL,
      "identity-providers:write",
      "scopes:write",
      "tokens:manage",
    ],
  },
  APPLICATION_ADMIN: {
    name: "Application Administrator",
    description: "Registers and manages applications and their credentials.",
    permissions: [
      "dashboard:read",
      "applications:read",
      "applications:write",
      "applications:credentials",
      "applications:delete",
      "identity-providers:read",
      "scopes:read",
      "tokens:read",
    ],
  },
  AUDITOR: {
    name: "Read Only Auditor",
    description: "Read-only access to configuration and audit logs.",
    permissions: READ_ALL,
  },
};
