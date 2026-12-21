/** Client for the management API's private listener (implements ManagementApi). */
import { serviceFetch } from "@thermis/server-kit";
import type {
  LoginContext,
  HomeRealmResult,
  ProviderRuntime,
  ConsentContext,
  PasswordHistoryResult,
  ChangePasswordTarget,
  AuthEventType,
  ManagementApi,
} from "../application/ports.js";

export type {
  LoginContext,
  HomeRealmResult,
  ProviderRuntime,
  ConsentContext,
  PasswordHistoryResult,
  ChangePasswordTarget,
  AuthEventType,
} from "../application/ports.js";

export class InternalApi implements ManagementApi {
  // The current request id goes along, so the API's log lines carry the same id.
  private readonly fetch: typeof fetch;

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly onEvent: (type: AuthEventType) => void,
    /** INTERNAL_API_TIMEOUT_MS: per call. */
    timeoutMs: number,
  ) {
    this.fetch = serviceFetch({ timeoutMs });
  }

  /** `nullOn`: an HTTP status that is an expected answer (returned as null) rather than a failure. */
  private async call<T>(path: string, init: RequestInit = {}, nullOn?: number): Promise<T> {
    const res = await this.fetch(`${this.baseUrl.replace(/\/$/, "")}/internal${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", ...(init.headers ?? {}) },
    });
    if (res.status === 204) return undefined as T;
    if (nullOn !== undefined && res.status === nullOn) return null as T;
    if (!res.ok) throw new Error(`Internal API ${path.split("?")[0]} failed with HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  loginContext(clientId: string) {
    return this.call<LoginContext>(`/v1/login-context?client_id=${encodeURIComponent(clientId)}`);
  }
  homeRealm(email: string, options: { lookup?: boolean } = {}) {
    return this.call<HomeRealmResult>(`/v1/home-realm`, { method: "POST", body: JSON.stringify({ email, ...options }) });
  }
  provider(slug: string) {
    return this.call<ProviderRuntime>(`/v1/providers/by-slug/${encodeURIComponent(slug)}`);
  }
  resolveIdentity(body: {
    providerId: string;
    upstreamSubject: string;
    email: string | null;
    displayName: string | null;
    profile?: Record<string, unknown>;
  }) {
    return this.call<{ subject: string }>(`/v1/identities/resolve`, { method: "POST", body: JSON.stringify(body) });
  }
  verifyLocal(email: string, password: string) {
    return this.call<{
      ok: boolean;
      reason?: string;
      account?: { id: string; email: string; displayName: string };
      providerId?: string | null;
      mfa?: "none" | "enroll" | "verify";
    }>(`/v1/local/verify`, {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
  }
  mfaEnroll(accountId: string) {
    // 409: TOTP is already enabled.
    return this.call<{ secret: string; otpauthUri: string } | null>(
      `/v1/local/mfa/enroll`,
      { method: "POST", body: JSON.stringify({ accountId }) },
      409,
    );
  }
  mfaConfirm(accountId: string, code: string) {
    return this.call<{ ok: true; recoveryCodes: string[] } | { ok: false; reason: "invalid_code" | "locked" | "already_enabled" }>(
      `/v1/local/mfa/confirm`,
      { method: "POST", body: JSON.stringify({ accountId, code }) },
    );
  }
  mfaVerify(accountId: string, code: string) {
    return this.call<{ ok: true } | { ok: false; reason: "invalid_code" | "locked" | "not_enrolled" }>(`/v1/local/mfa/verify`, {
      method: "POST",
      body: JSON.stringify({ accountId, code }),
    });
  }
  mfaRecover(accountId: string, code: string) {
    return this.call<{ ok: true; remaining: number } | { ok: false; reason: "invalid_code" | "locked" | "not_enrolled" }>(
      `/v1/local/mfa/recover`,
      { method: "POST", body: JSON.stringify({ accountId, code }) },
    );
  }
  /**
   * The provider and the last known profile behind a Hydra subject (null if unknown). Used when the
   * Hydra SSO session signs a user in to another application: the claims must still be issued.
   */
  async identity(subject: string): ReturnType<ManagementApi["identity"]> {
    try {
      return await this.call<NonNullable<Awaited<ReturnType<ManagementApi["identity"]>>>>(`/v1/identities/${encodeURIComponent(subject)}`);
    } catch {
      return null;
    }
  }
  /** Which provider established the identity behind a Hydra subject (null if unknown). */
  async identityProvider(subject: string): Promise<string | null> {
    return (await this.identity(subject))?.providerId ?? null;
  }
  /** Single use of a federation transaction, shared by every login-app replica. */
  consumeFederationTransaction(id: string, expiresAt: Date) {
    return this.call<{ firstUse: boolean }>(`/v1/federation-transactions/consume`, {
      method: "POST",
      body: JSON.stringify({ id, expiresAt: expiresAt.toISOString() }),
    });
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
  event(
    type: AuthEventType,
    data: { clientId?: string | null; providerId?: string | null; subject?: string | null; reason?: string | null },
  ) {
    this.onEvent(type);
    this.call(`/v1/auth-events`, { method: "POST", body: JSON.stringify({ type, ...data }) }).catch(() => undefined);
  }
}
