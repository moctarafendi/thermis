// Prisma implementation of the e-mail domain repository.
import type {
  EmailDomain,
  EmailDomainColumns,
  EmailDomainRepository,
  EmailDomainUnitOfWork,
} from "../../application/email-domains/ports.js";
import type { Actor } from "../../context.js";
import { UniqueConstraintError } from "../../lib/errors.js";
import { Prisma, type Db, type Tx } from "../../lib/prisma.js";
import { audit, type AuditEntry } from "./prisma-audit-log.js";

const domainInclude = { provider: { select: { id: true, name: true, type: true, status: true } } } as const;

export class PrismaEmailDomainRepository implements EmailDomainRepository {
  constructor(private readonly db: Db) {}

  list(): Promise<EmailDomain[]> {
    return this.db.emailDomain.findMany({ include: domainInclude, orderBy: { domain: "asc" } });
  }

  findById(id: string) {
    return this.db.emailDomain.findUnique({ where: { id } });
  }

  findProviderType(providerId: string) {
    return this.db.identityProvider.findUnique({ where: { id: providerId }, select: { type: true } });
  }

  inTransaction<T>(work: (uow: EmailDomainUnitOfWork) => Promise<T>): Promise<T> {
    return this.db
      .$transaction((tx) => work(new PrismaEmailDomainUnitOfWork(tx)))
      .catch((err: unknown) => {
        // P2002 = unique constraint (the domain is already mapped)
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new UniqueConstraintError(err);
        throw err;
      });
  }
}

class PrismaEmailDomainUnitOfWork implements EmailDomainUnitOfWork {
  constructor(private readonly tx: Tx) {}

  create(columns: EmailDomainColumns) {
    return this.tx.emailDomain.create({ data: columns, include: domainInclude });
  }

  update(id: string, columns: EmailDomainColumns) {
    return this.tx.emailDomain.update({ where: { id }, data: columns, include: domainInclude });
  }

  async delete(id: string) {
    await this.tx.emailDomain.delete({ where: { id } });
  }

  audit(actor: Actor, entry: AuditEntry) {
    return audit(this.tx, actor, entry);
  }
}
