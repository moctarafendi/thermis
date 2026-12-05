/** Client for the management API's private listener. */
export interface LoginContext {
  registered: boolean;
  application?: { id: string; name: string; status: string; type: string; requirePkce: boolean; logoUrl: string | null };
  providers?: { id: string; slug: string; name: string; type: string; label: string; isDefault: boolean; hasEmailDomains: boolean }[];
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
  scopes?: { name: string; displayName: string; description: string | null; kind: string; claims: string[]; showInConsent: boolean; apiResource: string | null }[];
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

export class InternalApi {
  constructor(private readonly baseUrl: string, private readonly token: string) {}

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}/internal${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status === 204) return undefined as T;
    if (!res.ok) throw new Error(`Internal API ${path.split("?")[0]} failed with HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  loginContext(clientId: string) {
    return this.call<LoginContext>(`/v1/login-context?client_id=${encodeURIComponent(clientId)}`);
  }
  homeRealm(email: string) {
    return this.call<HomeRealmResult>(`/v1/home-realm`, { method: "POST", body: JSON.stringify({ email }) });
  }
  provider(slug: string) {
    return this.call<ProviderRuntime>(`/v1/providers/by-slug/${encodeURIComponent(slug)}`);
  }
  resolveIdentity(body: { providerId: string; upstreamSubject: string; email: string | null; displayName: string | null; profile?: Record<string, unknown> }) {
    return this.call<{ subject: string }>(`/v1/identities/resolve`, { method: "POST", body: JSON.stringify(body) });
  }
  verifyLocal(email: string, password: string) {
    return this.call<{ ok: boolean; reason?: string; account?: { id: string; email: string; displayName: string }; providerId?: string | null }>(`/v1/local/verify`, {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
  }
  /**
   * The provider and the last known profile behind a Hydra subject (null if unknown). Used when the
   * Hydra SSO session signs a user in to another application: the claims must still be issued.
   */
  async identity(subject: string): Promise<{ providerId: string; providerType: string; profile: Record<string, unknown> } | null> {
    try {
      return await this.call<{ providerId: string; providerType: string; profile: Record<string, unknown> }>(`/v1/identities/${encodeURIComponent(subject)}`);
    } catch {
      return null;
    }
  }
  /** Which provider established the identity behind a Hydra subject (null if unknown). */
  async identityProvider(subject: string): Promise<string | null> {
    return (await this.identity(subject))?.providerId ?? null;
  }
  /** /api/PasswordHistory: the fields are forwarded as received; the API decides on missing values. */
  passwordHistory(body: { username: unknown; password: unknown; apiKey: unknown }) {
    return this.call<PasswordHistoryResult>(`/v1/password-history`, { method: "POST", body: JSON.stringify(body) });
  }
  /** /Account/ChangePassword: where the change password flow for this e-mail address lives. */
  changePasswordTarget(email: string) {
    return this.call<ChangePasswordTarget>(`/v1/change-password-target`, { method: "POST", body: JSON.stringify({ email }) });
  }
  consentContext(clientId: string) {
    return this.call<ConsentContext>(`/v1/consent-context?client_id=${encodeURIComponent(clientId)}`);
  }
  /** Fire-and-forget: statistics must never break a login. */
  event(type: AuthEventType, data: { clientId?: string | null; providerId?: string | null; subject?: string | null; reason?: string | null }) {
    this.call(`/v1/auth-events`, { method: "POST", body: JSON.stringify({ type, ...data }) }).catch(() => undefined);
  }
}
