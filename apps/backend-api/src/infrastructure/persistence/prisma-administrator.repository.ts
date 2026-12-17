// Prisma implementation of the administrator repository.
import type { RoleKey } from "@thermis/shared";
import type { AdministratorRepository, AdministratorUnitOfWork } from "../../application/administrators/ports.js";
import type { Administrator, AdministratorStatus, AdministratorWithRoles } from "../../domain/administrators/administrator.js";
import type { Db, Tx } from "../../lib/prisma.js";
import { audit } from "./prisma-audit-log.js";
import { runInTransaction } from "./prisma-transaction.js";
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";

const withRoles = { roles: { include: { role: true } } } as const;

type Row = Administrator & { roles: { role: { key: string } }[] };
const toDomain = ({ roles, ...a }: Row): AdministratorWithRoles => ({ ...a, roles: roles.map((x) => x.role.key as RoleKey) });

export class PrismaAdministratorRepository implements AdministratorRepository {
  constructor(private readonly db: Db) {}

  async list(): Promise<AdministratorWithRoles[]> {
    return (await this.db.administrator.findMany({ include: withRoles, orderBy: { email: "asc" } })).map(toDomain);
  }

  async findById(id: string): Promise<AdministratorWithRoles | null> {
    const row = await this.db.administrator.findUnique({ where: { id }, include: withRoles });
    return row ? toDomain(row) : null;
  }

  inTransaction<T>(work: (uow: AdministratorUnitOfWork) => Promise<T>): Promise<T> {
    return runInTransaction(this.db, (tx) => new PrismaAdministratorUnitOfWork(tx), work);
  }
}

class PrismaAdministratorUnitOfWork implements AdministratorUnitOfWork {
  constructor(private readonly tx: Tx) {}

  private roleIds(keys: RoleKey[]) {
    return this.tx.role.findMany({ where: { key: { in: keys } }, select: { id: true } });
  }

  async invite(email: string, displayName: string, roles: RoleKey[]): Promise<Administrator> {
    const ids = await this.roleIds(roles);
    return this.tx.administrator.create({
      data: { email, displayName, status: "INVITED", roles: { create: ids.map((r) => ({ roleId: r.id })) } },
    });
  }

  async update(id: string, change: { displayName?: string; status?: AdministratorStatus }): Promise<void> {
    await this.tx.administrator.update({ where: { id }, data: change });
  }

  async replaceRoles(id: string, roles: RoleKey[]): Promise<void> {
    const ids = await this.roleIds(roles);
    await this.tx.administratorRole.deleteMany({ where: { administratorId: id } });
    await this.tx.administratorRole.createMany({ data: ids.map((r) => ({ administratorId: id, roleId: r.id })) });
  }

  async revokeOpenSessions(id: string, at: Date): Promise<void> {
    await this.tx.adminSession.updateMany({ where: { administratorId: id, revokedAt: null }, data: { revokedAt: at } });
  }

  async delete(id: string): Promise<void> {
    await this.tx.administrator.delete({ where: { id } });
  }

  audit(actor: Actor, entry: AuditEntry): Promise<void> {
    return audit(this.tx, actor, entry);
  }
}
