// Prisma implementation of the identity-provider repository.
import type { HealthStatus, ProviderCheck } from "@thermis/shared";
import type {
  IdentityProviderRepository,
  IdentityProviderUnitOfWork,
  OidcColumns,
  ProviderColumns,
  SecretChange,
  TypeConfig,
} from "../../application/identity-providers/ports.js";
import type { Actor } from "../../context.js";
import type { IdentityProvider, IdentityProviderListItem } from "../../domain/identity-providers/identity-provider.js";
import type { Db, Prisma, Tx } from "../../lib/prisma.js";
import { audit, recordHistory, type AuditEntry } from "./prisma-audit-log.js";

/** Everything `IdentityProvider` needs, loaded in one query. */
const providerInclude = {
  oidc: true,
  entraId: true,
  azureB2c: true,
  externalId: true,
  claimMappings: { orderBy: { targetClaim: "asc" } },
  applications: { include: { application: { select: { id: true, name: true } } } },
  healthChecks: { orderBy: { checkedAt: "desc" }, take: 10 },
} satisfies Prisma.IdentityProviderInclude;

export class PrismaIdentityProviderRepository implements IdentityProviderRepository {
  constructor(private readonly db: Db) {}

  list(): Promise<IdentityProviderListItem[]> {
    return this.db.identityProvider.findMany({
      include: { oidc: { select: { issuer: true } }, _count: { select: { applications: true } } },
      orderBy: [{ displayOrder: "asc" }, { name: "asc" }],
    });
  }

  findById(id: string): Promise<IdentityProvider | null> {
    return this.db.identityProvider.findUnique({ where: { id }, include: providerInclude });
  }

  findHistory(providerId: string) {
    return this.db.configurationHistory.findMany({
      where: { entityType: "IDENTITY_PROVIDER", entityId: providerId },
      orderBy: { version: "desc" },
      take: 100,
    });
  }

  async localProviderExists(): Promise<boolean> {
    return (await this.db.identityProvider.count({ where: { type: "LOCAL" } })) > 0;
  }

  async slugExists(slug: string): Promise<boolean> {
    return (await this.db.identityProvider.count({ where: { slug } })) > 0;
  }

  async findOwnedDomains(providerId: string, limit: number): Promise<string[]> {
    const rows = await this.db.emailDomain.findMany({ where: { providerId }, select: { domain: true }, take: limit });
    return rows.map((d) => d.domain);
  }

  async countLocalAccounts(now: Date) {
    const [active, locked] = await Promise.all([
      this.db.localAccount.count({ where: { status: "ACTIVE" } }),
      this.db.localAccount.count({ where: { lockedUntil: { gt: now } } }),
    ]);
    return { active, locked };
  }

  inTransaction<T>(work: (uow: IdentityProviderUnitOfWork) => Promise<T>): Promise<T> {
    return this.db.$transaction((tx) => work(new PrismaIdentityProviderUnitOfWork(tx)));
  }
}

class PrismaIdentityProviderUnitOfWork implements IdentityProviderUnitOfWork {
  constructor(private readonly tx: Tx) {}

  async createProvider(id: string, slug: string, columns: ProviderColumns) {
    await this.tx.identityProvider.create({ data: { id, slug, ...columns } });
  }

  async updateProviderIfVersion(id: string, expectedVersion: number, columns: ProviderColumns & { slug?: string }) {
    const res = await this.tx.identityProvider.updateMany({
      where: { id, version: expectedVersion },
      data: { ...columns, version: { increment: 1 } },
    });
    return res.count > 0;
  }

  async replaceClaimMappings(providerId: string, mappings: { sourceClaim: string; targetClaim: string }[]) {
    await this.tx.providerClaimMapping.deleteMany({ where: { providerId } });
    if (mappings.length) await this.tx.providerClaimMapping.createMany({ data: mappings.map((m) => ({ providerId, ...m })) });
  }

  async createOidcConfig(providerId: string, config: OidcColumns, clientSecretEnvelope: string | null) {
    await this.tx.oidcProviderConfig.create({ data: { providerId, ...config, clientSecretEnvelope } });
  }

  async updateOidcConfig(providerId: string, config: OidcColumns, secret: SecretChange) {
    const secretColumn =
      secret.kind === "set" ? { clientSecretEnvelope: secret.envelope } : secret.kind === "clear" ? { clientSecretEnvelope: null } : {};
    await this.tx.oidcProviderConfig.update({ where: { providerId }, data: { ...config, ...secretColumn } });
  }

  async upsertTypeConfig(providerId: string, config: TypeConfig) {
    switch (config.kind) {
      case "entraId":
        await this.tx.entraIdConfig.upsert({ where: { providerId }, create: { providerId, ...config.data }, update: config.data });
        return;
      case "azureB2c":
        await this.tx.azureB2CConfig.upsert({ where: { providerId }, create: { providerId, ...config.data }, update: config.data });
        return;
      case "externalId":
        await this.tx.entraExternalIdConfig.upsert({ where: { providerId }, create: { providerId, ...config.data }, update: config.data });
        return;
    }
  }

  async recordHealthCheck(
    providerId: string,
    result: { status: HealthStatus; checks: ProviderCheck[]; durationMs: number },
    triggeredBy: string | null,
  ) {
    const row = await this.tx.providerHealthCheck.create({
      data: {
        providerId,
        status: result.status,
        checks: result.checks as unknown as Prisma.InputJsonValue,
        durationMs: result.durationMs,
        triggeredBy,
      },
    });
    await this.tx.identityProvider.update({
      where: { id: providerId },
      data: { healthStatus: result.status, lastHealthCheckAt: row.checkedAt },
    });
    return { id: row.id, checkedAt: row.checkedAt };
  }

  async deleteProvider(id: string) {
    await this.tx.identityProvider.delete({ where: { id } });
  }

  async recordHistory(actor: Actor, providerId: string, snapshot: unknown, changeSummary: string) {
    await recordHistory(this.tx, actor, "IDENTITY_PROVIDER", providerId, snapshot, changeSummary);
  }

  audit(actor: Actor, entry: AuditEntry) {
    return audit(this.tx, actor, entry);
  }
}
