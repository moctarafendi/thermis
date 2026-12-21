// The lockout of local accounts over the atomic attempt counter: every password or MFA code reserves an
// attempt before it is checked, so parallel guesses can never get past LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS.
import { afterFailedSignIn, lockoutEnd, type LockoutPolicy } from "../../domain/login/login.js";
import type { SignInAttemptStore } from "./ports.js";

/** Reserves one attempt; null means the account is locked (or this reservation locked it). */
export function reserveAttempt(store: SignInAttemptStore, accountId: string, policy: LockoutPolicy, now: Date): Promise<number | null> {
  return store.reserveSignInAttempt(accountId, policy.maxFailedSignIns, now, lockoutEnd(now, policy));
}

/**
 * After a wrong password or code under reservation `attempt` (which is already counted): locks the account
 * when that was the last allowed attempt. True when the account is now locked.
 */
export async function failAttempt(
  store: SignInAttemptStore,
  accountId: string,
  attempt: number,
  policy: LockoutPolicy,
  now: Date,
): Promise<boolean> {
  const next = afterFailedSignIn(attempt - 1, now, policy);
  if (next.locked && next.lockedUntil) await store.lockSignIn(accountId, next.lockedUntil);
  return next.locked;
}
