import type { IdentityProviderType, ProviderStatus } from "@thermis/shared";
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../common/ports.js";

/** An e-mail domain mapping with the provider it routes to. */
export interface EmailDomain {
  id: string;
  domain: string;
  providerId: string;
  groupLabel: string | null;
  isActive: boolean;
  description: string | null;
  updatedAt: Date;
  provider: { id: string; name: string; type: IdentityProviderType; status: ProviderStatus };
}

export interface EmailDomainColumns {
  domain: string;
  providerId: string;
  groupLabel: string | null;
  isActive: boolean;
  description: string | null;
}

export interface EmailDomainRepository {
  /** Sorted by domain. */
  list(): Promise<EmailDomain[]>;
  findById(id: string): Promise<Omit<EmailDomain, "provider"> | null>;
  findProviderType(providerId: string): Promise<{ type: IdentityProviderType } | null>;
  /** Throws UniqueConstraintError when the domain is already mapped. */
  inTransaction<T>(work: (uow: EmailDomainUnitOfWork) => Promise<T>): Promise<T>;
}

export interface EmailDomainUnitOfWork {
  create(columns: EmailDomainColumns): Promise<EmailDomain>;
  update(id: string, columns: EmailDomainColumns): Promise<EmailDomain>;
  delete(id: string): Promise<void>;
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}
