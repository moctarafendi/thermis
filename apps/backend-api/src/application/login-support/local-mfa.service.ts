// TOTP second factor of local accounts: enrolment, code checks (with the same lockout as passwords),
// recovery codes and the administrator reset. The password step lives in SignInService.
import { SYSTEM_ACTOR, type Actor } from "../../context.js";
import { afterFailedSignIn, type LockoutPolicy } from "../../domain/login/login.js";
import { hashRecoveryCode, matchTotp, newRecoveryCodes, newTotpSecret, otpauthUri } from "../../domain/login/totp.js";
import { AppError } from "../../lib/errors.js";
import type { LocalMfaRepository, LocalMfaState } from "./ports.js";

export type MfaMode = "required" | "off";
export type MfaStage = "none" | "enroll" | "verify";
export type MfaCodeResult = { ok: true } | { ok: false; reason: "invalid_code" | "locked" | "not_enrolled" };

const secretContext = (accountId: string) => `local-account-totp:${accountId}`;

export class LocalMfaService {
  constructor(
    private readonly repository: LocalMfaRepository,
    private readonly vault: { encrypt(p: string, c: string): string; decrypt(e: string, c: string): string },
    private readonly hydra: { revokeLoginSessions(p: { subject: string }): Promise<void> },
    private readonly lockout: LockoutPolicy,
    private readonly mode: MfaMode,
    private readonly now: () => Date = () => new Date(),
  ) {}

  stageFor(account: { totpEnabledAt: Date | null }): MfaStage {
    if (this.mode === "off") return "none";
    return account.totpEnabledAt ? "verify" : "enroll";
  }

  async identityStatus(accountId: string): Promise<{ mfaRequired: boolean; mfaEnrolled: boolean }> {
    const state = await this.repository.findMfaState(accountId);
    return { mfaRequired: this.mode === "required", mfaEnrolled: !!state?.totpEnabledAt };
  }

  /** Starts (or repeats) enrolment: the same pending secret is returned until it is confirmed. */
  async enroll(accountId: string): Promise<{ secret: string; otpauthUri: string }> {
    const account = await this.repository.findMfaState(accountId);
    if (!account || account.status === "DISABLED") throw AppError.notFound("Local account");
    if (account.totpEnabledAt) throw AppError.conflict("Two-factor authentication is already enabled for this account");
    let secret: string;
    if (account.totpSecretEnc) {
      secret = this.vault.decrypt(account.totpSecretEnc, secretContext(accountId));
    } else {
      secret = newTotpSecret();
      await this.repository.setPendingTotpSecret(accountId, this.vault.encrypt(secret, secretContext(accountId)));
    }
    return { secret, otpauthUri: otpauthUri(secret, account.email) };
  }

  /** Finishes enrolment with the first valid code; returns the one-time recovery codes. */
  async confirm(
    accountId: string,
    code: string,
  ): Promise<{ ok: true; recoveryCodes: string[] } | { ok: false; reason: "invalid_code" | "locked" }> {
    const account = await this.repository.findMfaState(accountId);
    if (!account || account.status === "DISABLED") return { ok: false, reason: "invalid_code" };
    if (this.isLocked(account)) return { ok: false, reason: "locked" };
    if (!account.totpSecretEnc || account.totpEnabledAt) return { ok: false, reason: "invalid_code" };
    const now = this.now();
    const secret = this.vault.decrypt(account.totpSecretEnc, secretContext(accountId));
    const step = matchTotp(secret, code, now, account.totpLastUsedStep);
    if (step === null) return { ok: false, reason: await this.recordFailure(account) };
    const recoveryCodes = newRecoveryCodes();
    // Conditional on the secret that was checked: a double submit or a concurrent reset loses here.
    const enabled = await this.repository.enableTotp(accountId, account.totpSecretEnc, now, step, recoveryCodes.map(hashRecoveryCode));
    if (!enabled) return { ok: false, reason: "invalid_code" };
    const subject = await this.repository.findLocalSubject(accountId);
    if (subject) await this.hydra.revokeLoginSessions({ subject });
    await this.repository.audit(SYSTEM_ACTOR, this.auditEntry("local_account.mfa_enrolled", account));
    return { ok: true, recoveryCodes };
  }

  /** Checks a code at sign-in; each code works once. */
  async verify(accountId: string, code: string): Promise<MfaCodeResult> {
    const account = await this.repository.findMfaState(accountId);
    if (!account || account.status === "DISABLED") return { ok: false, reason: "invalid_code" };
    if (this.isLocked(account)) return { ok: false, reason: "locked" };
    if (!account.totpSecretEnc || !account.totpEnabledAt) return { ok: false, reason: "not_enrolled" };
    const secret = this.vault.decrypt(account.totpSecretEnc, secretContext(accountId));
    const step = matchTotp(secret, code, this.now(), account.totpLastUsedStep);
    // A lost race on the step (the same code sent twice at once) counts as a wrong code.
    if (step === null || !(await this.repository.claimTotpStep(accountId, step))) {
      return { ok: false, reason: await this.recordFailure(account) };
    }
    await this.repository.setSignInState(accountId, { failedAttempts: 0, lockedUntil: null });
    return { ok: true };
  }

  /** Signs in with a one-time recovery code instead of a TOTP code. */
  async recover(accountId: string, code: string): Promise<{ ok: true; remaining: number } | Exclude<MfaCodeResult, { ok: true }>> {
    const account = await this.repository.findMfaState(accountId);
    if (!account || account.status === "DISABLED") return { ok: false, reason: "invalid_code" };
    if (this.isLocked(account)) return { ok: false, reason: "locked" };
    if (!account.totpEnabledAt) return { ok: false, reason: "not_enrolled" };
    const used = await this.repository.useRecoveryCode(accountId, hashRecoveryCode(code), this.now());
    if (!used.used) return { ok: false, reason: await this.recordFailure(account) };
    await this.repository.setSignInState(accountId, { failedAttempts: 0, lockedUntil: null });
    await this.repository.audit(SYSTEM_ACTOR, this.auditEntry("local_account.mfa_recovery_used", account, { remaining: used.remaining }));
    return { ok: true, remaining: used.remaining };
  }

  /** Administrator reset: the account enrols again at its next sign-in; its sessions end. */
  async reset(accountId: string, actor: Actor): Promise<void> {
    const cleared = await this.repository.resetTotp(accountId);
    if (!cleared) throw AppError.notFound("Local account");
    const subject = await this.repository.findLocalSubject(accountId);
    if (subject) {
      await this.hydra.revokeLoginSessions({ subject });
      await this.repository.revokeAdminSessions(subject, this.now());
    }
    await this.repository.audit(actor, {
      action: "local_account.mfa_reset",
      targetType: "local_account",
      targetId: accountId,
      targetName: cleared.email,
    });
  }

  async resetByEmail(email: string, actor: Actor): Promise<void> {
    const id = await this.repository.findLocalAccountIdByEmail(email.trim().toLowerCase());
    if (!id) throw AppError.notFound("Local account");
    await this.reset(id, actor);
  }

  private isLocked(account: LocalMfaState): boolean {
    return !!account.lockedUntil && account.lockedUntil > this.now();
  }

  /** Counts a wrong code like a wrong password; "locked" when this failure locks the account. */
  private async recordFailure(account: LocalMfaState): Promise<"invalid_code" | "locked"> {
    const next = afterFailedSignIn(account.failedAttempts, this.now(), this.lockout);
    await this.repository.setSignInState(
      account.id,
      next.locked
        ? { failedAttempts: next.failedAttempts, lockedUntil: next.lockedUntil }
        : { failedAttempts: next.failedAttempts, lockedUntil: account.lockedUntil },
    );
    return next.locked ? "locked" : "invalid_code";
  }

  private auditEntry(action: string, account: LocalMfaState, details?: unknown) {
    return { action, targetType: "local_account", targetId: account.id, targetName: account.email, details };
  }
}
