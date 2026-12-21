// Contracts behind the private API of the login app and Hydra's token hook
// (≈ Thermis.Application/LoginSupport/Interfaces).
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { DirectoryTarget, LookupProvider } from "../../domain/login/login.js";
import type { ClientPolicy } from "../../domain/token-hook/token-hook.js";

export interface LoginContextRow {
  application: { id: string; name: string; status: string; type: string; requirePkce: boolean; logoUrl: string | null };
  /** Ordered by display order. */
  providers: {
    id: string;
    slug: string;
    name: string;
    type: string;
    status: string;
    loginButtonLabel: string | null;
    isDefault: boolean;
    isUnknownDomainFallback: boolean;
    passwordResetUrl: string | null;
    activeEmailDomains: number;
  }[];
}

export interface EmailDomainRoute {
  isActive: boolean;
  groupLabel: string | null;
  provider: LookupProvider & {
    slug: string;
    type: string;
    name: string;
    status: string;
    userLookupEnabled: boolean;
    passwordResetUrl: string | null;
  };
}

export interface ProviderConfigRow {
  id: string;
  slug: string;
  name: string;
  type: string;
  status: string;
  trustEmail: boolean;
  passwordResetUrl: string | null;
  claimMappings: { sourceClaim: string; targetClaim: string }[];
  oidc: {
    issuer: string;
    clientId: string;
    clientSecretEnvelope: string | null;
    tokenEndpointAuthMethod: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    userinfoEndpoint: string | null;
    jwksUri: string;
    endSessionEndpoint: string | null;
    scopes: string[];
    usePkce: boolean;
  } | null;
  entraId: { tenancy: "SINGLE_TENANT" | "MULTI_TENANT"; tenantId: string; allowedTenantIds: string[]; cloudInstance: string } | null;
  azureB2c: { tenantName: string; tenantId: string; policy: string; customDomain: string | null } | null;
  externalId: { tenantSubdomain: string; tenantId: string; customDomain: string | null } | null;
}

export interface ConsentContextRow {
  application: { id: string; name: string; status: string; logoUrl: string | null };
  claims: { claimName: string; source: string; value: string; target: string }[];
}

export interface CatalogScopeRow {
  name: string;
  displayName: string;
  description: string | null;
  kind: string;
  claims: string[];
  showInConsent: boolean;
  apiResourceName: string | null;
}

export interface LocalAccountRow {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  status: string;
  failedAttempts: number;
  lockedUntil: Date | null;
  totpEnabledAt: Date | null;
}

export interface LocalMfaState {
  id: string;
  email: string;
  status: string;
  failedAttempts: number;
  lockedUntil: Date | null;
  totpSecretEnc: string | null;
  totpEnabledAt: Date | null;
  totpLastUsedStep: number | null;
}

/**
 * The failed-attempt counter of a local account, shared by passwords and MFA codes. Every method is one
 * atomic statement and none writes back a value read earlier, so parallel attempts are never undercounted
 * and cannot clear a lock another request has just set.
 */
export interface SignInAttemptStore {
  /**
   * Reserves one attempt BEFORE the password or code is checked: failedAttempts + 1, unless the account is
   * locked at `now`. If the counter already stood at `maxAttempts` (the last allowed attempt is still being
   * checked or never finished), this attempt locks the account until `lockUntil` (counter 0) instead.
   * Returns the attempt number (1..maxAttempts), or null when the account is (now) locked or does not exist.
   */
  reserveSignInAttempt(accountId: string, maxAttempts: number, now: Date, lockUntil: Date): Promise<number | null>;
  /** Gives a reservation back (a correct password that does not finish the sign-in): failedAttempts - 1, never below 0. */
  releaseSignInAttempt(accountId: string): Promise<void>;
  /** Locks the account until `until` and resets the counter (the failure that used the last allowed attempt). */
  lockSignIn(accountId: string, until: Date): Promise<void>;
  /** A finished sign-in: failedAttempts 0, lockedUntil NULL. */
  clearSignInAttempts(accountId: string): Promise<void>;
}

/** TOTP state and recovery codes of local accounts. */
export interface LocalMfaRepository extends SignInAttemptStore {
  findMfaState(accountId: string): Promise<LocalMfaState | null>;
  setPendingTotpSecret(accountId: string, secretEnc: string): Promise<void>;
  /** Atomic: stores `step` only when totpLastUsedStep is NULL or lower; false when another request won. */
  claimTotpStep(accountId: string, step: number): Promise<boolean>;
  /**
   * Atomic and conditional: only while TOTP is not enabled and the stored secret is still `secretEnc` (the
   * value the code was checked against). Then, in one transaction: totpEnabledAt, totpLastUsedStep, old
   * codes deleted, new hashes inserted, failedAttempts 0, lockedUntil NULL. False when another request won.
   */
  enableTotp(accountId: string, secretEnc: string, at: Date, step: number, recoveryCodeHashes: string[]): Promise<boolean>;
  /** Atomic: marks an unused code used. */
  useRecoveryCode(accountId: string, codeHash: string, at: Date): Promise<{ used: boolean; remaining: number }>;
  /** Clears the three columns and deletes the codes; null when the account does not exist. */
  resetTotp(accountId: string): Promise<{ email: string } | null>;
  findLocalAccountIdByEmail(email: string): Promise<string | null>;
  /** FederatedIdentity.id of the account under the LOCAL provider, or null before its first sign-in. */
  findLocalSubject(accountId: string): Promise<string | null>;
  /** Revokes the portal sessions of the administrator whose subject this is; returns how many. */
  revokeAdminSessions(subject: string, at: Date): Promise<number>;
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}

export type AuthEventType = "LOGIN_SUCCESS" | "LOGIN_FAILURE" | "LOGIN_REJECTED" | "CONSENT_GRANTED" | "CONSENT_DENIED" | "LOGOUT";

/** Queries and writes of the login-support use cases. */
export interface LoginSupportRepository extends SignInAttemptStore {
  findLoginContext(clientId: string): Promise<LoginContextRow | null>;
  findEmailDomainRoute(domain: string): Promise<EmailDomainRoute | null>;
  /** The provider of the domain (whatever its state), or null when the domain is not registered. */
  findDomainProvider(domain: string): Promise<{ id: string; changePasswordUrl: string | null } | null>;
  /** First active Azure AD B2C provider with a change-password URL (display order, then creation). */
  findDefaultB2cChangePassword(): Promise<{ id: string; changePasswordUrl: string } | null>;
  findProviderBySlug(slug: string): Promise<ProviderConfigRow | null>;
  findConsentContext(clientId: string): Promise<ConsentContextRow | null>;
  listCatalogScopes(): Promise<CatalogScopeRow[]>;

  /** Creates or updates the identity; an omitted profile keeps the stored one. Returns its id (the subject). */
  upsertFederatedIdentity(i: {
    providerId: string;
    upstreamSubject: string;
    email: string | null;
    displayName: string | null;
    profile: Record<string, unknown> | undefined;
    at: Date;
  }): Promise<string>;
  findFederatedIdentity(id: string): Promise<{
    providerId: string;
    providerType: string;
    upstreamSubject: string;
    profileClaims: unknown;
    email: string | null;
    displayName: string | null;
  } | null>;
  findLocalAccountById(id: string): Promise<LocalAccountRow | null>;
  findLocalAccountByEmail(email: string): Promise<LocalAccountRow | null>;
  /** The active LOCAL identity provider, if any. */
  findLocalProviderId(): Promise<string | null>;
  recordAuthEvent(e: {
    type: AuthEventType;
    clientId: string | null;
    providerId: string | null;
    subject: string | null;
    reason: string | null;
  }): Promise<void>;
  /** Records the first use of a federation transaction; false when it was used before (a replay). Atomic. */
  markFederationTransactionUsed(id: string, expiresAt: Date): Promise<boolean>;
  purgeExpiredFederationTransactions(now: Date): Promise<void>;

  findClientPolicy(clientId: string): Promise<ClientPolicy | null>;
}

export interface SecretDecryptor {
  decrypt(envelope: string, context: string): string;
}

export interface DirectoryLookupPort {
  userExists(target: DirectoryTarget, email: string): Promise<"found" | "not_found" | "unavailable">;
}

export interface PasswordVerifier {
  verify(password: string, hash: string): Promise<boolean>;
  /** A valid hash of nothing, verified for unknown accounts so their timing matches known ones. */
  dummyHash(): Promise<string>;
}

export interface TokenStatsRecorder {
  record(clientId: string, grantType: string, denied: boolean): void;
}

export interface Warner {
  warn(obj: object, msg: string): void;
}
