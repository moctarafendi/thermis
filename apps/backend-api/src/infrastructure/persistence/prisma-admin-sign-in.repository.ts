// Prisma implementations of the sign-in stores: login transactions, administrators and their sessions.
import type { AdminSessionRepository, LoginTransactionStore } from "../../application/auth/ports.js";
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { LoginTransaction, SignInCandidate } from "../../domain/auth/admin-sign-in.js";
import type { Db } from "../../lib/prisma.js";
import { audit } from "./prisma-audit-log.js";

export class PrismaLoginTransactionStore implements LoginTransactionStore {
  constructor(private readonly db: Db) {}

  async purgeExpired(now: Date): Promise<void> {
    await this.db.adminLoginTransaction.deleteMany({ where: { expiresAt: { lt: now } } });
  }

  async save(tx: LoginTransaction): Promise<void> {
    await this.db.adminLoginTransaction.create({ data: tx });
  }

  find(state: string): Promise<LoginTransaction | null> {
    return this.db.adminLoginTransaction.findUnique({ where: { id: state } });
  }

  async delete(state: string): Promise<void> {
    await this.db.adminLoginTransaction.delete({ where: { id: state } });
  }
}

export class PrismaAdminSessionRepository implements AdminSessionRepository {
  constructor(private readonly db: Db) {}

  findBySubject(subject: string): Promise<SignInCandidate | null> {
    return this.db.administrator.findUnique({ where: { subject } });
  }

  findByEmail(email: string): Promise<SignInCandidate | null> {
    return this.db.administrator.findUnique({ where: { email } });
  }

  linkInvitation(id: string, subject: string): Promise<SignInCandidate> {
    return this.db.administrator.update({ where: { id }, data: { subject, status: "ACTIVE" } });
  }

  async createSession(session: {
    tokenHash: string;
    administratorId: string;
    hydraSid: string | null;
    ipAddress: string | null;
    userAgent: string | null;
    expiresAt: Date;
  }): Promise<void> {
    await this.db.adminSession.create({ data: session });
  }

  async recordLogin(administratorId: string, at: Date): Promise<void> {
    await this.db.administrator.update({ where: { id: administratorId }, data: { lastLoginAt: at } });
  }

  async revokeSession(sessionId: string, at: Date): Promise<void> {
    await this.db.adminSession.update({ where: { id: sessionId }, data: { revokedAt: at } });
  }

  audit(actor: Actor, entry: AuditEntry): Promise<void> {
    return audit(this.db, actor, entry);
  }
}
