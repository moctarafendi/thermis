// Contracts of the login app (≈ Thermis.Auth.Application/Interfaces): what it needs from the
// management API (private listener) and from Hydra's admin API. The DTOs are those of the
// management API's /internal/v1/* endpoints.
import type { OAuth2Api } from "@ory/hydra-client-fetch";

export interface LoginContext {
  registered: boolean;
  application?: { id: string; name: string; status: string; type: string; requirePkce: boolean; logoUrl: string | null };
  providers?: {
    id: string;
    slug: string;
    name: string;
    type: string;
    label: string;
    isDefault: boolean;
    hasEmailDomains: boolean;
    /** E-mail addresses whose domain is not registered go to this provider (at most one). */
    unknownDomainFallback: boolean;
    /** Where "Forgot password?" sends users of this provider (used for the unknown-domain provider). */
    passwordResetUrl: string | null;
  }[];
}

export type HomeRealmResult =
  | { result: "invalid_email" }
  | { result: "unknown_domain" }
  | { result: "inactive_domain" }
  | {
      result: "ok";
      email: string;
      provider: { id: string; slug: string; type: string; name: string };
      lookup: "found" | "not_found" | "unavailable" | "skipped";
      passwordResetUrl: string | null;
      groupLabel: string | null;
    };

export interface ProviderRuntime {
  id: string;
  slug: string;
  name: string;
  type: "ENTRA_ID" | "AZURE_AD_B2C" | "ENTRA_EXTERNAL_ID" | "GENERIC_OIDC" | "LOCAL";
  trustEmail: boolean;
  passwordResetUrl: string | null;
  claimMappings: { sourceClaim: string; targetClaim: string }[];
  oidc: {
    issuer: string;
    clientId: string;
    clientSecret: string | null;
    tokenEndpointAuthMethod: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    userinfoEndpoint: string | null;
    jwksUri: string;
    endSessionEndpoint: string | null;
    scopes: string[];
    usePkce: boolean;
  } | null;
  entra: { tenancy: "SINGLE_TENANT" | "MULTI_TENANT"; tenantId: string; allowedTenantIds: string[] } | null;
  allowInsecure: boolean;
}

export interface ConsentContext {
  registered: boolean;
  application?: { id: string; name: string; status: string; logoUrl: string | null };
  scopes?: {
    name: string;
    displayName: string;
    description: string | null;
    kind: string;
    claims: string[];
    showInConsent: boolean;
    apiResource: string | null;
  }[];
  claims?: { claimName: string; source: "STATIC" | "USER_CLAIM"; value: string; target: "ID_TOKEN" | "ACCESS_TOKEN" | "BOTH" }[];
}

export type PasswordHistoryResult =
  | { outcome: "unauthorized" }
  | { outcome: "invalid"; userMessage: string }
  | { outcome: "rejected"; code: string; userMessage: string }
  | { outcome: "ok"; row: { id: number; username: string; password: string; createdDate: string | null; expiredDate: string | null } };

export type ChangePasswordTarget =
  | { result: "invalid_email" }
  | { result: "not_configured"; providerId?: string; source: "email_domain" | "default_b2c" }
  | { result: "ok"; url: string; providerId: string; source: "email_domain" | "default_b2c" };

export type AuthEventType = "LOGIN_SUCCESS" | "LOGIN_FAILURE" | "LOGIN_REJECTED" | "CONSENT_GRANTED" | "CONSENT_DENIED" | "LOGOUT";

export interface ManagementApi {
  loginContext(clientId: string): Promise<LoginContext>;
  /** `lookup: false`: only the domain's provider, no upstream directory (Graph) lookup. */
  homeRealm(email: string, options?: { lookup?: boolean }): Promise<HomeRealmResult>;
  provider(slug: string): Promise<ProviderRuntime>;
  resolveIdentity(body: {
    providerId: string;
    upstreamSubject: string;
    email: string | null;
    displayName: string | null;
    profile?: Record<string, unknown>;
  }): Promise<{ subject: string }>;
  verifyLocal(
    email: string,
    password: string,
  ): Promise<{
    ok: boolean;
    reason?: string;
    account?: { id: string; email: string; displayName: string };
    providerId?: string | null;
    /** Second step after the password; absent is the same as "none". */
    mfa?: "none" | "enroll" | "verify";
  }>;
  /**
   * Starts (or repeats) TOTP enrolment: the pending secret, which stays the same until confirmed.
   * null when TOTP is already enabled (the API's 409), e.g. after enrolling in another tab.
   */
  mfaEnroll(accountId: string): Promise<{ secret: string; otpauthUri: string } | null>;
  /** `already_enabled`: TOTP is on already (a double submit whose twin won); the codes went to that request. */
  mfaConfirm(
    accountId: string,
    code: string,
  ): Promise<{ ok: true; recoveryCodes: string[] } | { ok: false; reason: "invalid_code" | "locked" | "already_enabled" }>;
  mfaVerify(accountId: string, code: string): Promise<{ ok: true } | { ok: false; reason: "invalid_code" | "locked" | "not_enrolled" }>;
  mfaRecover(
    accountId: string,
    code: string,
  ): Promise<{ ok: true; remaining: number } | { ok: false; reason: "invalid_code" | "locked" | "not_enrolled" }>;
  /** Provider and last known profile behind a Hydra subject; null when unknown or unreachable. */
  identity(subject: string): Promise<{
    providerId: string;
    providerType: string;
    profile: Record<string, unknown>;
    mfaRequired?: boolean;
    mfaEnrolled?: boolean;
  } | null>;
  passwordHistory(body: { username: unknown; password: unknown; apiKey: unknown }): Promise<PasswordHistoryResult>;
  changePasswordTarget(email: string): Promise<ChangePasswordTarget>;
  consentContext(clientId: string): Promise<ConsentContext>;
  /** Marks a federation transaction used; firstUse is false when it was used before (a replay). */
  consumeFederationTransaction(id: string, expiresAt: Date): Promise<{ firstUse: boolean }>;
  /** Fire-and-forget: statistics must never break a login. */
  event(
    type: AuthEventType,
    data: { clientId?: string | null; providerId?: string | null; subject?: string | null; reason?: string | null },
  ): void;
}

/** The part of Hydra's admin API the login app uses (login, consent and logout requests). */
export type HydraAdminPort = Pick<
  OAuth2Api,
  | "getOAuth2LoginRequest"
  | "acceptOAuth2LoginRequest"
  | "rejectOAuth2LoginRequest"
  | "getOAuth2ConsentRequest"
  | "acceptOAuth2ConsentRequest"
  | "rejectOAuth2ConsentRequest"
  | "getOAuth2LogoutRequest"
  | "acceptOAuth2LogoutRequest"
  | "rejectOAuth2LogoutRequest"
>;
