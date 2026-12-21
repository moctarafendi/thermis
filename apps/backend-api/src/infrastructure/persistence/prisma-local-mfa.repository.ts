// Prisma implementation of the TOTP repository of local accounts.
import type { LocalMfaRepository, LocalMfaState } from "../../application/login-support/ports.js";
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { Db } from "../../lib/prisma.js";
import { audit } from "./prisma-audit-log.js";

export class PrismaLocalMfaRepository implements LocalMfaRepository {
  constructor(private readonly db: Db) {}

  findMfaState(accountId: string): Promise<LocalMfaState | null> {
    return this.db.localAccount.findUnique({
      where: { id: accountId },
      select: {
        id: true,
        email: true,
        status: true,
        failedAttempts: true,
        lockedUntil: true,
        totpSecretEnc: true,
        totpEnabledAt: true,
        totpLastUsedStep: true,
      },
    });
  }

  async setPendingTotpSecret(accountId: string, secretEnc: string): Promise<void> {
    await this.db.localAccount.update({ where: { id: accountId }, data: { totpSecretEnc: secretEnc } });
  }

  async claimTotpStep(accountId: string, step: number): Promise<boolean> {
    const { count } = await this.db.localAccount.updateMany({
      where: { id: accountId, OR: [{ totpLastUsedStep: null }, { totpLastUsedStep: { lt: step } }] },
      data: { totpLastUsedStep: step },
    });
    return count === 1;
  }

  async enableTotp(accountId: string, secretEnc: string, at: Date, step: number, recoveryCodeHashes: string[]): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const { count } = await tx.localAccount.updateMany({
        where: { id: accountId, totpEnabledAt: null, totpSecretEnc: secretEnc },
        data: { totpEnabledAt: at, totpLastUsedStep: step, failedAttempts: 0, lockedUntil: null },
      });
      if (count !== 1) return false;
      await tx.localAccountRecoveryCode.deleteMany({ where: { localAccountId: accountId } });
      await tx.localAccountRecoveryCode.createMany({
        data: recoveryCodeHashes.map((codeHash) => ({ localAccountId: accountId, codeHash })),
      });
      return true;
    });
  }

  async useRecoveryCode(accountId: string, codeHash: string, at: Date): Promise<{ used: boolean; remaining: number }> {
    const { count } = await this.db.localAccountRecoveryCode.updateMany({
      where: { localAccountId: accountId, codeHash, usedAt: null },
      data: { usedAt: at },
    });
    const remaining = await this.db.localAccountRecoveryCode.count({ where: { localAccountId: accountId, usedAt: null } });
    return { used: count === 1, remaining };
  }

  async resetTotp(accountId: string): Promise<{ email: string } | null> {
    return this.db.$transaction(async (tx) => {
      const account = await tx.localAccount.findUnique({ where: { id: accountId }, select: { email: true } });
      if (!account) return null;
      await tx.localAccountRecoveryCode.deleteMany({ where: { localAccountId: accountId } });
      await tx.localAccount.update({
        where: { id: accountId },
        data: { totpSecretEnc: null, totpEnabledAt: null, totpLastUsedStep: null },
      });
      return { email: account.email };
    });
  }

  async findLocalAccountIdByEmail(email: string): Promise<string | null> {
    return (await this.db.localAccount.findUnique({ where: { email }, select: { id: true } }))?.id ?? null;
  }

  async findLocalSubject(accountId: string): Promise<string | null> {
    const identity = await this.db.federatedIdentity.findFirst({
      where: { upstreamSubject: accountId, provider: { type: "LOCAL" } },
      select: { id: true },
    });
    return identity?.id ?? null;
  }

  async revokeAdminSessions(subject: string, at: Date): Promise<number> {
    const { count } = await this.db.adminSession.updateMany({
      where: { revokedAt: null, administrator: { subject } },
      data: { revokedAt: at },
    });
    return count;
  }

  async setSignInState(accountId: string, state: { failedAttempts: number; lockedUntil: Date | null }): Promise<void> {
    await this.db.localAccount.update({ where: { id: accountId }, data: state });
  }

  audit(actor: Actor, entry: AuditEntry): Promise<void> {
    return audit(this.db, actor, entry);
  }
}
