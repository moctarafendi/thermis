// E-mail domains for home-realm discovery (the Duende `RegisteredDomains` table):
// the login page routes `user@<domain>` to the provider mapped here.
// Governed by the identity-provider permissions.
import type { EmailDomainData, EmailDomainDto } from "@thermis/shared";
import type { Actor } from "../../context.js";
import { assertProviderCanOwnDomains, domainAlreadyMappedError } from "../../domain/identity-providers/email-domain.rules.js";
import { AppError, UniqueConstraintError } from "../../lib/errors.js";
import { diff } from "../../security/redact.js";
import type { EmailDomain, EmailDomainColumns, EmailDomainRepository } from "./ports.js";

export function toEmailDomainDto(d: EmailDomain): EmailDomainDto {
  return {
    id: d.id,
    domain: d.domain,
    providerId: d.providerId,
    providerName: d.provider.name,
    providerType: d.provider.type,
    providerStatus: d.provider.status,
    groupLabel: d.groupLabel ?? "",
    isActive: d.isActive,
    description: d.description ?? "",
    updatedAt: d.updatedAt.toISOString(),
  };
}

function toColumns(i: EmailDomainData): EmailDomainColumns {
  return {
    domain: i.domain,
    providerId: i.providerId,
    groupLabel: i.groupLabel || null,
    isActive: i.isActive,
    description: i.description || null,
  };
}

export class EmailDomainService {
  constructor(private readonly repository: EmailDomainRepository) {}

  async list(): Promise<EmailDomainDto[]> {
    return (await this.repository.list()).map(toEmailDomainDto);
  }

  async create(input: EmailDomainData, actor: Actor): Promise<EmailDomainDto> {
    assertProviderCanOwnDomains(await this.repository.findProviderType(input.providerId));
    const row = await this.repository
      .inTransaction(async (uow) => {
        const d = await uow.create(toColumns(input));
        await uow.audit(actor, {
          action: "email_domain.created",
          targetType: "email_domain",
          targetId: d.id,
          targetName: d.domain,
          details: { ...input, provider: d.provider.name },
        });
        return d;
      })
      .catch(mapConflict(input.domain));
    return toEmailDomainDto(row);
  }

  async update(id: string, input: EmailDomainData, actor: Actor): Promise<EmailDomainDto> {
    const existing = await this.repository.findById(id);
    if (!existing) throw AppError.notFound("E-mail domain");
    assertProviderCanOwnDomains(await this.repository.findProviderType(input.providerId));
    const row = await this.repository
      .inTransaction(async (uow) => {
        const d = await uow.update(id, toColumns(input));
        const before = {
          domain: existing.domain,
          providerId: existing.providerId,
          groupLabel: existing.groupLabel ?? "",
          isActive: existing.isActive,
          description: existing.description ?? "",
        };
        await uow.audit(actor, {
          action: "email_domain.updated",
          targetType: "email_domain",
          targetId: id,
          targetName: d.domain,
          details: { changes: diff(before, input) },
        });
        return d;
      })
      .catch(mapConflict(input.domain));
    return toEmailDomainDto(row);
  }

  async delete(id: string, actor: Actor): Promise<void> {
    const existing = await this.repository.findById(id);
    if (!existing) throw AppError.notFound("E-mail domain");
    await this.repository.inTransaction(async (uow) => {
      await uow.delete(id);
      await uow.audit(actor, { action: "email_domain.deleted", targetType: "email_domain", targetId: id, targetName: existing.domain });
    });
  }
}

const mapConflict =
  (domain: string) =>
  (err: unknown): never => {
    if (err instanceof UniqueConstraintError) throw domainAlreadyMappedError(domain);
    throw err;
  };
