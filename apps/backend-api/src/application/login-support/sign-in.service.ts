// Subjects behind a sign-in: federated identities, local-account passwords (with lockout), the
// profile of a subject, and the authentication event log.
import { afterFailedSignIn, federatedProfile, localProfile } from "../../domain/login/login.js";
import { AppError } from "../../lib/errors.js";
import type { AuthEventType, LoginSupportRepository, PasswordVerifier } from "./ports.js";

export type LocalVerifyResult =
  | { ok: false; reason: "invalid_credentials" | "locked" }
  | { ok: true; account: { id: string; email: string; displayName: string }; providerId: string | null };

export class SignInService {
  constructor(
    private readonly repository: LoginSupportRepository,
    private readonly passwords: PasswordVerifier,
  ) {}

  /** The stable Hydra subject of an upstream account (created on first sign-in). */
  async resolveIdentity(i: { providerId: string; upstreamSubject: string; email?: string | null; displayName?: string | null; profile?: Record<string, unknown> }): Promise<{ subject: string }> {
    const subject = await this.repository.upsertFederatedIdentity({
      providerId: i.providerId,
      upstreamSubject: i.upstreamSubject,
      email: i.email ?? null,
      displayName: i.displayName ?? null,
      profile: i.profile,
      at: new Date(),
    });
    return { subject };
  }

  /** Provider and profile claims of a subject: a federated identity, else a local account. */
  async profile(subject: string) {
    const identity = await this.repository.findFederatedIdentity(subject);
    if (identity) return { providerId: identity.providerId, providerType: identity.providerType, profile: federatedProfile(identity) };
    // Local accounts use their own id as the Hydra subject.
    const account = await this.repository.findLocalAccountById(subject);
    const localProviderId = account ? await this.repository.findLocalProviderId() : null;
    if (!account || !localProviderId) throw AppError.notFound("Identity");
    return { providerId: localProviderId, providerType: "LOCAL", profile: localProfile(account) };
  }

  /**
   * Checks a local-account password. Unknown and disabled accounts answer like a wrong password;
   * five wrong passwords lock the account (see domain/login).
   */
  async verifyLocal(rawEmail: string, password: string): Promise<LocalVerifyResult> {
    const email = rawEmail.trim().toLowerCase();
    const account = await this.repository.findLocalAccountByEmail(email);
    if (!account) {
      await this.passwords.verify(password, await this.passwords.dummyHash()); // equalise timing
      return { ok: false, reason: "invalid_credentials" };
    }
    if (account.status === "DISABLED") return { ok: false, reason: "invalid_credentials" };
    if (account.lockedUntil && account.lockedUntil > new Date()) return { ok: false, reason: "locked" };
    if (!(await this.passwords.verify(password, account.passwordHash))) {
      const next = afterFailedSignIn(account.failedAttempts, new Date());
      await this.repository.setSignInState(account.id, next.locked ? { failedAttempts: next.failedAttempts, lockedUntil: next.lockedUntil } : { failedAttempts: next.failedAttempts, lockedUntil: account.lockedUntil });
      return { ok: false, reason: next.locked ? "locked" : "invalid_credentials" };
    }
    await this.repository.setSignInState(account.id, { failedAttempts: 0, lockedUntil: null });
    return { ok: true, account: { id: account.id, email: account.email, displayName: account.displayName }, providerId: await this.repository.findLocalProviderId() };
  }

  recordEvent(e: { type: AuthEventType; clientId?: string | null; providerId?: string | null; subject?: string | null; reason?: string | null }): Promise<void> {
    return this.repository.recordAuthEvent({ type: e.type, clientId: e.clientId ?? null, providerId: e.providerId ?? null, subject: e.subject ?? null, reason: e.reason ?? null });
  }
}
