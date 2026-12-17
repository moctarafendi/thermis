// Prisma implementation of the API resource repository (resources and their permissions).
import type {
  ApiResourceColumns,
  ApiResourceRepository,
  ApiResourceUnitOfWork,
  PermissionColumns,
} from "../../application/catalog/ports.js";
import type { ApiResource, ApiResourceListItem, ApiResourceWithUsage, ResourcePermission } from "../../domain/catalog/catalog.js";
import type { Db, Tx } from "../../lib/prisma.js";
import { PrismaUnitOfWork, runInTransaction } from "./prisma-transaction.js";

export class PrismaApiResourceRepository implements ApiResourceRepository {
  constructor(private readonly db: Db) {}

  async list(): Promise<ApiResourceListItem[]> {
    const rows = await this.db.apiResource.findMany({
      include: {
        scopes: { select: { id: true, name: true } },
        permissions: { orderBy: { name: "asc" } },
        _count: { select: { applications: true } },
      },
      orderBy: { name: "asc" },
    });
    return rows.map(({ _count, ...r }) => ({ ...r, applicationCount: _count.applications }));
  }

  async findById(id: string): Promise<ApiResourceWithUsage | null> {
    const row = await this.db.apiResource.findUnique({
      where: { id },
      include: { _count: { select: { applications: true, scopes: true } } },
    });
    if (!row) return null;
    const { _count, ...r } = row;
    return { ...r, applicationCount: _count.applications, scopeCount: _count.scopes };
  }

  findPermission(resourceId: string, permissionId: string): Promise<ResourcePermission | null> {
    return this.db.resourcePermission.findFirst({ where: { id: permissionId, apiResourceId: resourceId } });
  }

  inTransaction<T>(work: (uow: ApiResourceUnitOfWork) => Promise<T>): Promise<T> {
    return runInTransaction(this.db, (tx) => new PrismaApiResourceUnitOfWork(tx), work);
  }
}

class PrismaApiResourceUnitOfWork extends PrismaUnitOfWork implements ApiResourceUnitOfWork {
  constructor(tx: Tx) {
    super(tx, "API_RESOURCE");
  }

  create(columns: ApiResourceColumns): Promise<ApiResource> {
    return this.tx.apiResource.create({ data: columns });
  }

  update(id: string, columns: ApiResourceColumns): Promise<ApiResource> {
    return this.tx.apiResource.update({ where: { id }, data: columns });
  }

  /** Permissions are removed by the ON DELETE CASCADE foreign key. */
  async delete(id: string): Promise<void> {
    await this.tx.apiResource.delete({ where: { id } });
  }

  createPermission(columns: PermissionColumns): Promise<ResourcePermission> {
    return this.tx.resourcePermission.create({ data: columns });
  }

  async deletePermission(id: string): Promise<void> {
    await this.tx.resourcePermission.delete({ where: { id } });
  }
}
