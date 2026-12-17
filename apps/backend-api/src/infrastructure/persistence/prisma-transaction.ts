// Shared plumbing for Prisma repositories: transactions with unique-violation mapping, and the
// history/audit writes every unit of work offers.
import type { Actor } from "../../context.js";
import { UniqueConstraintError } from "../../lib/errors.js";
import { Prisma, type Db, type Tx } from "../../lib/prisma.js";
import { audit, recordHistory, type AuditEntry } from "./prisma-audit-log.js";

/** Runs `work` in one transaction. P2002 (unique constraint) becomes a UniqueConstraintError. */
export function runInTransaction<U, T>(db: Db, unitOfWork: (tx: Tx) => U, work: (uow: U) => Promise<T>): Promise<T> {
  return db
    .$transaction((tx) => work(unitOfWork(tx)))
    .catch((err: unknown) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new UniqueConstraintError(err);
      throw err;
    });
}

type ConfigEntityType = Parameters<typeof recordHistory>[2];

/** Base unit of work: configuration history for one entity type, plus audit. */
export abstract class PrismaUnitOfWork {
  constructor(
    protected readonly tx: Tx,
    private readonly entityType: ConfigEntityType,
  ) {}

  async recordHistory(actor: Actor, entityId: string, snapshot: unknown, changeSummary: string): Promise<void> {
    await recordHistory(this.tx, actor, this.entityType, entityId, snapshot, changeSummary);
  }

  audit(actor: Actor, entry: AuditEntry): Promise<void> {
    return audit(this.tx, actor, entry);
  }
}
