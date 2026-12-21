// The atomic failed-attempt counter of local accounts (SignInAttemptStore), the base of the login-support
// and the TOTP repositories. Each method is a single statement: Postgres serialises concurrent updates of
// the row and evaluates every SET and WHERE on its latest committed version.
import type { SignInAttemptStore } from "../../application/login-support/ports.js";
import type { Db } from "../../lib/prisma.js";

export class PrismaSignInAttempts implements SignInAttemptStore {
  constructor(protected readonly db: Db) {}

  async reserveSignInAttempt(accountId: string, maxAttempts: number, now: Date, lockUntil: Date): Promise<number | null> {
    // Counter at the maximum = the last allowed attempt is taken: this one locks the account (counter 0).
    const rows = await this.db.$queryRaw<{ failedAttempts: number }[]>`
      UPDATE "LocalAccount"
      SET "failedAttempts" = CASE WHEN "failedAttempts" >= ${maxAttempts}::int THEN 0 ELSE "failedAttempts" + 1 END,
          "lockedUntil" = CASE WHEN "failedAttempts" >= ${maxAttempts}::int THEN ${lockUntil}::timestamp(3) ELSE "lockedUntil" END,
          "updatedAt" = ${now}::timestamp(3)
      WHERE "id" = ${accountId}::uuid AND ("lockedUntil" IS NULL OR "lockedUntil" <= ${now}::timestamp(3))
      RETURNING "failedAttempts"`;
    const attempt = Number(rows[0]?.failedAttempts ?? 0);
    return attempt > 0 ? attempt : null; // no row: locked (or unknown); 0: locked by this reservation
  }

  async releaseSignInAttempt(accountId: string): Promise<void> {
    await this.db.localAccount.updateMany({
      where: { id: accountId, failedAttempts: { gt: 0 } },
      data: { failedAttempts: { decrement: 1 } },
    });
  }

  async lockSignIn(accountId: string, until: Date): Promise<void> {
    await this.db.localAccount.update({ where: { id: accountId }, data: { failedAttempts: 0, lockedUntil: until } });
  }

  async clearSignInAttempts(accountId: string): Promise<void> {
    await this.db.localAccount.update({ where: { id: accountId }, data: { failedAttempts: 0, lockedUntil: null } });
  }
}
