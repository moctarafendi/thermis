// Prisma implementation of the token policy repository.
import type { TokenPolicyColumns, TokenPolicyRepository, TokenPolicyUnitOfWork } from "../../application/catalog/ports.js";
import type { TokenPolicy, TokenPolicyWithApplications, TokenPolicyWithUsage } from "../../domain/catalog/catalog.js";
import type { Db, Tx } from "../../lib/prisma.js";
import { PrismaUnitOfWork, runInTransaction } from "./prisma-transaction.js";

const usage = { _count: { select: { applications: true } } } as const;

export class PrismaTokenPolicyRepository implements TokenPolicyRepository {
  constructor(private readonly db: Db) {}

  async list(): Promise<TokenPolicyWithUsage[]> {
    const rows = await this.db.tokenPolicy.findMany({ include: usage, orderBy: [{ system: "desc" }, { name: "asc" }] });
    return rows.map(({ _count, ...p }) => ({ ...p, applicationCount: _count.applications }));
  }

  async findById(id: string): Promise<TokenPolicyWithUsage | null> {
    const row = await this.db.tokenPolicy.findUnique({ where: { id }, include: usage });
    if (!row) return null;
    const { _count, ...p } = row;
    return { ...p, applicationCount: _count.applications };
  }

  findWithApplications(id: string): Promise<TokenPolicyWithApplications | null> {
    return this.db.tokenPolicy.findUnique({ where: { id }, include: { applications: { select: { id: true, name: true } } } });
  }

  inTransaction<T>(work: (uow: TokenPolicyUnitOfWork) => Promise<T>): Promise<T> {
    return runInTransaction(this.db, (tx) => new PrismaTokenPolicyUnitOfWork(tx), work);
  }
}

class PrismaTokenPolicyUnitOfWork extends PrismaUnitOfWork implements TokenPolicyUnitOfWork {
  constructor(tx: Tx) {
    super(tx, "TOKEN_POLICY");
  }

  create(columns: TokenPolicyColumns): Promise<TokenPolicy> {
    return this.tx.tokenPolicy.create({ data: columns });
  }

  update(id: string, columns: TokenPolicyColumns): Promise<TokenPolicy> {
    return this.tx.tokenPolicy.update({ where: { id }, data: columns });
  }

  async delete(id: string): Promise<void> {
    await this.tx.tokenPolicy.delete({ where: { id } });
  }
}
