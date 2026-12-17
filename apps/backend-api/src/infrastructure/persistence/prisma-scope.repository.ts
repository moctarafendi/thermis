// Prisma implementation of the scope repository.
import type { ScopeColumns, ScopeRepository, ScopeUnitOfWork } from "../../application/catalog/ports.js";
import type { Scope, ScopeListItem, ScopeWithUsage } from "../../domain/catalog/catalog.js";
import type { Db, Tx } from "../../lib/prisma.js";
import { PrismaUnitOfWork, runInTransaction } from "./prisma-transaction.js";

const usage = { _count: { select: { applications: true } } } as const;

export class PrismaScopeRepository implements ScopeRepository {
  constructor(private readonly db: Db) {}

  async list(): Promise<ScopeListItem[]> {
    const rows = await this.db.scope.findMany({ include: { apiResource: true, ...usage }, orderBy: [{ kind: "asc" }, { name: "asc" }] });
    return rows.map(({ apiResource, _count, ...s }) => ({
      ...s,
      apiResourceName: apiResource?.name ?? null,
      applicationCount: _count.applications,
    }));
  }

  async findById(id: string): Promise<ScopeWithUsage | null> {
    const row = await this.db.scope.findUnique({ where: { id }, include: usage });
    if (!row) return null;
    const { _count, ...s } = row;
    return { ...s, applicationCount: _count.applications };
  }

  async apiResourceExists(id: string): Promise<boolean> {
    return (await this.db.apiResource.count({ where: { id } })) > 0;
  }

  inTransaction<T>(work: (uow: ScopeUnitOfWork) => Promise<T>): Promise<T> {
    return runInTransaction(this.db, (tx) => new PrismaScopeUnitOfWork(tx), work);
  }
}

class PrismaScopeUnitOfWork extends PrismaUnitOfWork implements ScopeUnitOfWork {
  constructor(tx: Tx) {
    super(tx, "SCOPE");
  }

  create(columns: ScopeColumns): Promise<Scope> {
    return this.tx.scope.create({ data: columns });
  }

  update(id: string, columns: ScopeColumns): Promise<Scope> {
    return this.tx.scope.update({ where: { id }, data: columns });
  }

  async delete(id: string): Promise<void> {
    await this.tx.scope.delete({ where: { id } });
  }
}
