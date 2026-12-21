// Subjects behind a sign-in: federated identities, local-account passwords (with lockout), the
// profile of a subject, and the authentication event log.
import { federatedProfile, localProfile, type LockoutPolicy } from "../../domain/login/login.js";
import { AppError } from "../../lib/errors.js";
import type { LocalMfaService, MfaStage } from "./local-mfa.service.js";
import type { AuthEventType, LoginSupportRepository, PasswordVerifier } from "./ports.js";
import { failAttempt, reserveAttempt } from "./sign-in-attempts.js";

export type LocalVerifyResult =
  | { ok: false; reason: "invalid_credentials" | "locked" }
  | { ok: true; account: { id: string; email: string; displayName: string }; providerId: string | null; mfa: MfaStage };

/** A federation transaction is remembered at most this long, whatever expiry the caller sends. */
const MAX_TRANSACTION_LIFETIME_MS = 60 * 60 * 1000;
/** Expired transaction rows are deleted at most this often (per process). */
const PURGE_INTERVAL_MS = 60 * 1000;

export class SignInService {
  private lastPurge = 0;

  constructor(
    private readonly repository: LoginSupportRepository,
    private readonly passwords: PasswordVerifier,
    private readonly lockout: LockoutPolicy,
    private readonly mfa: Pick<LocalMfaService, "stageFor" | "identityStatus">,
  ) {}

  /**
   * Makes a federation transaction of the login app single use: true the first time its id is seen,
   * false for every later (replayed) use. The row is kept until the transaction expires.
   */
  async consumeFederationTransaction(id: string, expiresAt: Date): Promise<{ firstUse: boolean }> {
    const now = Date.now();
    if (now - this.lastPurge >= PURGE_INTERVAL_MS) {
      this.lastPurge = now;
      await this.repository.purgeExpiredFederationTransactions(new Date(now));
    }
    const until = new Date(Math.min(Math.max(expiresAt.getTime(), now), now + MAX_TRANSACTION_LIFETIME_MS));
    return { firstUse: await this.repository.markFederationTransactionUsed(id, until) };
  }

  /** The stable Hydra subject of an upstream account (created on first sign-in). */
  async resolveIdentity(i: {
    providerId: string;
    upstreamSubject: string;
    email?: string | null;
    displayName?: string | null;
    profile?: Record<string, unknown>;
  }): Promise<{ subject: string }> {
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
    if (identity) {
      const base = { providerId: identity.providerId, providerType: identity.providerType, profile: federatedProfile(identity) };
      return identity.providerType === "LOCAL" ? { ...base, ...(await this.mfa.identityStatus(identity.upstreamSubject)) } : base;
    }
    // Local accounts use their own id as the Hydra subject.
    const account = await this.repository.findLocalAccountById(subject);
    const localProviderId = account ? await this.repository.findLocalProviderId() : null;
    if (!account || !localProviderId) throw AppError.notFound("Identity");
    return {
      providerId: localProviderId,
      providerType: "LOCAL",
      profile: localProfile(account),
      ...(await this.mfa.identityStatus(account.id)),
    };
  }

  /**
   * Checks a local-account password. Unknown and disabled accounts answer like a wrong password;
   * LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS wrong passwords in a row lock the account (see domain/login).
   */
  async verifyLocal(rawEmail: string, password: string): Promise<LocalVerifyResult> {
    const email = rawEmail.trim().toLowerCase();
    const account = await this.repository.findLocalAccountByEmail(email);
    if (!account) {
      await this.passwords.verify(password, await this.passwords.dummyHash()); // equalise timing
      return { ok: false, reason: "invalid_credentials" };
    }
    if (account.status === "DISABLED") return { ok: false, reason: "invalid_credentials" };
    const now = new Date();
    if (account.lockedUntil && account.lockedUntil > now) return { ok: false, reason: "locked" };
    // The attempt is counted before the (slow) hash check, so parallel guesses cannot pass the limit.
    const attempt = await reserveAttempt(this.repository, account.id, this.lockout, now);
    if (attempt === null) return { ok: false, reason: "locked" };
    if (!(await this.passwords.verify(password, account.passwordHash))) {
      const locked = await failAttempt(this.repository, account.id, attempt, this.lockout, now);
      return { ok: false, reason: locked ? "locked" : "invalid_credentials" };
    }
    // With a second factor the counter is reset only after the correct code, so a stolen password
    // cannot be used to wipe the failed-code count: the reservation is merely given back.
    const mfa = this.mfa.stageFor(account);
    if (mfa === "none") await this.repository.clearSignInAttempts(account.id);
    else await this.repository.releaseSignInAttempt(account.id);
    return {
      ok: true,
      account: { id: account.id, email: account.email, displayName: account.displayName },
      providerId: await this.repository.findLocalProviderId(),
      mfa,
    };
  }

  recordEvent(e: {
    type: AuthEventType;
    clientId?: string | null;
    providerId?: string | null;
    subject?: string | null;
    reason?: string | null;
  }): Promise<void> {
    return this.repository.recordAuthEvent({
      type: e.type,
      clientId: e.clientId ?? null,
      providerId: e.providerId ?? null,
      subject: e.subject ?? null,
      reason: e.reason ?? null,
    });
  }
}
