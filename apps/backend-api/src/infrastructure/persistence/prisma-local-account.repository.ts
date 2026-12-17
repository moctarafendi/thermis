// Prisma implementation of the local-account repository.
import type { LocalAccountRepository } from "../../application/administrators/ports.js";
import type { Actor } from "../../context.js";
import type { LocalAccount } from "../../domain/administrators/administrator.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import { UniqueConstraintError } from "../../lib/errors.js";
import { Prisma, type Db } from "../../lib/prisma.js";
import { audit } from "./prisma-audit-log.js";

export class PrismaLocalAccountRepository implements LocalAccountRepository {
  constructor(private readonly db: Db) {}

  list(): Promise<LocalAccount[]> {
    return this.db.localAccount.findMany({ orderBy: { email: "asc" } });
  }

  create(columns: { email: string; displayName: string; passwordHash: string }): Promise<LocalAccount> {
    return this.db.localAccount.create({ data: columns }).catch((err: unknown) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new UniqueConstraintError(err);
      throw err;
    });
  }

  // KNOWN QUIRK (kept by the refactor): any failed update, not only a missing row, yields null and
  // so a 404. Narrow it to P2025 (record not found) if database errors should surface as 500.
  setPassword(id: string, passwordHash: string, changedAt: Date): Promise<LocalAccount | null> {
    return this.db.localAccount
      .update({ where: { id }, data: { passwordHash, passwordChangedAt: changedAt, failedAttempts: 0, lockedUntil: null } })
      .catch(() => null);
  }

  setStatus(id: string, status: "ACTIVE" | "DISABLED"): Promise<LocalAccount | null> {
    return this.db.localAccount.update({ where: { id }, data: { status, failedAttempts: 0, lockedUntil: null } }).catch(() => null);
  }

  audit(actor: Actor, entry: AuditEntry): Promise<void> {
    return audit(this.db, actor, entry);
  }
}
