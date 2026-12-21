// Rules behind the login app (≈ Thermis.Domain/Login): local-account lockout, the profile of a
// signed-in subject, and the directory a provider's accounts can be looked up in. Pure functions.

// ─────────── local accounts: lockout ───────────

/** LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS / LOCAL_ACCOUNT_LOCKOUT_MINUTES. */
export interface LockoutPolicy {
  /** Consecutive wrong passwords that lock the account. */
  maxFailedSignIns: number;
  /** How long the account then stays locked. */
  lockMinutes: number;
}

/**
 * State after one more wrong password. The failure that reaches maxFailedSignIns locks the account
 * for lockMinutes and resets the counter (so the next lock again needs maxFailedSignIns failures).
 */
export function afterFailedSignIn(
  failedAttempts: number,
  now: Date,
  policy: LockoutPolicy,
): { failedAttempts: number; lockedUntil: Date | null; locked: boolean } {
  const failed = failedAttempts + 1;
  return failed >= policy.maxFailedSignIns
    ? { failedAttempts: 0, lockedUntil: lockoutEnd(now, policy), locked: true }
    : { failedAttempts: failed, lockedUntil: null, locked: false };
}

/** When a lock that starts at `now` ends. */
export function lockoutEnd(now: Date, policy: LockoutPolicy): Date {
  return new Date(now.getTime() + policy.lockMinutes * 60_000);
}

// ─────────── profile of a signed-in subject ───────────

export type Profile = Record<string, unknown>;

/**
 * Claims of a federated identity: the stored upstream profile, or (rows from before profiles were
 * stored) what was always kept: e-mail and display name.
 */
export function federatedProfile(i: { profileClaims: unknown; email: string | null; displayName: string | null }): Profile {
  const stored = (i.profileClaims ?? null) as Profile | null;
  return (
    stored ?? {
      ...(i.email ? { email: i.email, email_verified: false, preferred_username: i.email } : {}),
      ...(i.displayName ? { name: i.displayName } : {}),
    }
  );
}

/** Claims of a local account (its id is the Hydra subject). */
export function localProfile(a: { email: string; displayName: string }): Profile {
  return { email: a.email, email_verified: true, name: a.displayName, preferred_username: a.email };
}

// ─────────── directory lookup target (home-realm discovery) ───────────

export interface DirectoryTarget {
  providerId: string;
  type: "ENTRA_ID" | "AZURE_AD_B2C" | "ENTRA_EXTERNAL_ID";
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** Authority host of the tenant's cloud (sovereign clouds included). */
  cloudInstance: string;
  /** B2C / External ID: the tenant's `*.onmicrosoft.com` issuer for local accounts. Entra ID: null. */
  identityIssuer: string | null;
}

export interface LookupProvider {
  id: string;
  oidc: { clientId: string; clientSecretEnvelope: string | null } | null;
  entraId: { tenantId: string; tenancy: string; cloudInstance: string } | null;
  azureB2c: { tenantId: string; tenantName: string } | null;
  externalId: { tenantId: string; tenantSubdomain: string } | null;
}

/**
 * The Microsoft Graph directory where the provider's users can be looked up, or null when there is
 * none: no client secret, a multi-tenant Entra ID (no single directory), or a generic provider.
 * `decrypt` turns the stored secret envelope into the client secret.
 */
export function directoryTargetOf(p: LookupProvider, decrypt: (envelope: string) => string): DirectoryTarget | null {
  if (!p.oidc?.clientSecretEnvelope) return null;
  const base = { providerId: p.id, clientId: p.oidc.clientId, clientSecret: decrypt(p.oidc.clientSecretEnvelope) };
  if (p.entraId && p.entraId.tenancy === "SINGLE_TENANT") {
    return { ...base, type: "ENTRA_ID", tenantId: p.entraId.tenantId, cloudInstance: p.entraId.cloudInstance, identityIssuer: null };
  }
  const cloud = "https://login.microsoftonline.com";
  if (p.azureB2c)
    return {
      ...base,
      type: "AZURE_AD_B2C",
      tenantId: p.azureB2c.tenantId,
      cloudInstance: cloud,
      identityIssuer: `${p.azureB2c.tenantName}.onmicrosoft.com`,
    };
  if (p.externalId)
    return {
      ...base,
      type: "ENTRA_EXTERNAL_ID",
      tenantId: p.externalId.tenantId,
      cloudInstance: cloud,
      identityIssuer: `${p.externalId.tenantSubdomain}.onmicrosoft.com`,
    };
  return null;
}
