// Prisma implementation of the application repository (≈ an EF Core repository in .NET).
// All SQL for applications lives here; the use cases only see the ApplicationRepository port.
import type { ApplicationData } from "@thermis/shared";
import type {
  ApplicationColumns,
  ApplicationListQuery,
  ApplicationRepository,
  ApplicationUnitOfWork,
  ClientUris,
  OAuthClientMirror,
} from "../../application/applications/ports.js";
import type { Actor } from "../../context.js";
import type { Application, ApplicationListItem, CatalogReferences, ResolvedReferences } from "../../domain/applications/application.js";
import type { CredentialDescriptor } from "../../domain/applications/application.rules.js";
import type { ApplicationStatus } from "@thermis/shared";
import type { Db, Prisma, Tx } from "../../lib/prisma.js";
import { audit, recordHistory, type AuditEntry } from "./prisma-audit-log.js";

/** Everything `Application` needs, loaded in one query. */
const applicationInclude = {
  oauthClient: {
    include: {
      redirectUris: true,
      postLogoutRedirectUris: true,
      credentials: { orderBy: { createdAt: "desc" } },
    },
  },
  scopes: { include: { scope: true } },
  audiences: { include: { apiResource: true } },
  identityProviders: { include: { provider: true } },
  permissions: { include: { permission: { include: { apiResource: true } } } },
  claims: { orderBy: { claimName: "asc" } },
  tokenPolicy: true,
  samlServiceProvider: true,
} satisfies Prisma.ApplicationInclude;

export class PrismaApplicationRepository implements ApplicationRepository {
  constructor(private readonly db: Db) {}

  async list(q: ApplicationListQuery): Promise<{ total: number; rows: ApplicationListItem[] }> {
    const where: Prisma.ApplicationWhereInput = {
      ...(q.type ? { type: q.type } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.environment ? { environment: q.environment } : {}),
      ...(q.q
        ? {
            OR: [
              { name: { contains: q.q, mode: "insensitive" } },
              { owner: { contains: q.q, mode: "insensitive" } },
              { businessDomain: { contains: q.q, mode: "insensitive" } },
              { oauthClient: { hydraClientId: { contains: q.q, mode: "insensitive" } } },
            ],
          }
        : {}),
    };
    const [total, rows] = await this.db.$transaction([
      this.db.application.count({ where }),
      this.db.application.findMany({
        where,
        include: { oauthClient: true, identityProviders: { include: { provider: true } } },
        orderBy: { [q.sort]: q.order },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    return { total, rows };
  }

  findById(id: string): Promise<Application | null> {
    return this.db.application.findUnique({ where: { id }, include: applicationInclude });
  }

  findHistory(applicationId: string) {
    return this.db.configurationHistory.findMany({
      where: { entityType: "APPLICATION", entityId: applicationId },
      orderBy: { version: "desc" },
      take: 100,
    });
  }

  async findActivity(applicationId: string, hydraClientId: string | null) {
    const [auditRows, authentication] = await Promise.all([
      this.db.auditLog.findMany({
        where: { targetType: "application", targetId: applicationId },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      hydraClientId
        ? this.db.authEvent.findMany({ where: { clientId: hydraClientId }, orderBy: { createdAt: "desc" }, take: 100 })
        : Promise.resolve([]),
    ]);
    return { audit: auditRows, authentication };
  }

  async findCatalogReferences(data: ApplicationData): Promise<CatalogReferences> {
    const [scopes, apiResources, providers, tokenPolicy] = await Promise.all([
      this.db.scope.findMany({ where: { name: { in: data.oauth.scopes } }, include: { apiResource: true } }),
      this.db.apiResource.findMany({ where: { id: { in: data.oauth.audiences } } }),
      this.db.identityProvider.findMany({ where: { id: { in: data.identityProviders.providerIds } } }),
      data.token.tokenPolicyId
        ? this.db.tokenPolicy.findUnique({ where: { id: data.token.tokenPolicyId } })
        : this.db.tokenPolicy.findFirst({ where: { system: true }, orderBy: { createdAt: "asc" } }),
    ]);
    return { scopes, apiResources, providers, tokenPolicy };
  }

  findPermissions(ids: string[]) {
    return this.db.resourcePermission.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  }

  async findSamlEntityOwner(entityId: string) {
    const row = await this.db.samlServiceProvider.findUnique({
      where: { entityId },
      select: { applicationId: true, application: { select: { name: true } } },
    });
    return row ? { applicationId: row.applicationId, name: row.application.name } : null;
  }

  async listActiveSamlServiceProviders() {
    const rows = await this.db.application.findMany({
      where: { type: "SAML", status: "ACTIVE", oauthClient: { isNot: null }, samlServiceProvider: { isNot: null } },
      select: { id: true, name: true, oauthClient: { select: { hydraClientId: true } }, samlServiceProvider: true },
      orderBy: { name: "asc" },
    });
    return rows.map((r) => ({ id: r.id, name: r.name, hydraClientId: r.oauthClient!.hydraClientId, saml: r.samlServiceProvider! }));
  }

  async markFailed(applicationId: string, reason: string): Promise<void> {
    await this.db.application.update({ where: { id: applicationId }, data: { status: "FAILED", statusReason: reason } });
  }

  inTransaction<T>(work: (uow: ApplicationUnitOfWork) => Promise<T>): Promise<T> {
    return this.db.$transaction((tx) => work(new PrismaApplicationUnitOfWork(tx)));
  }
}

class PrismaApplicationUnitOfWork implements ApplicationUnitOfWork {
  constructor(private readonly tx: Tx) {}

  createApplication(columns: ApplicationColumns & { status: ApplicationStatus; createdById: string | null }) {
    return this.tx.application.create({ data: columns, select: { id: true } });
  }

  async updateApplicationIfVersion(id: string, expectedVersion: number, columns: ApplicationColumns & { status?: ApplicationStatus }) {
    const res = await this.tx.application.updateMany({
      where: { id, version: expectedVersion },
      data: { ...columns, version: { increment: 1 } },
    });
    return res.count > 0;
  }

  async setStatus(
    id: string,
    change: { status: ApplicationStatus; statusReason: string | null; disabledAt?: Date | null },
    options?: { incrementVersion?: boolean },
  ) {
    await this.tx.application.update({
      where: { id },
      data: { ...change, ...(options?.incrementVersion ? { version: { increment: 1 } } : {}) },
    });
  }

  async replaceAssignments(applicationId: string, data: ApplicationData, refs: ResolvedReferences) {
    const tx = this.tx;
    await tx.applicationScope.deleteMany({ where: { applicationId } });
    await tx.applicationAudience.deleteMany({ where: { applicationId } });
    await tx.applicationIdentityProvider.deleteMany({ where: { applicationId } });
    await tx.applicationClaim.deleteMany({ where: { applicationId } });
    if (refs.scopeIds.length) await tx.applicationScope.createMany({ data: refs.scopeIds.map((scopeId) => ({ applicationId, scopeId })) });
    if (refs.audienceIds.length)
      await tx.applicationAudience.createMany({ data: refs.audienceIds.map((apiResourceId) => ({ applicationId, apiResourceId })) });
    if (refs.providerIds.length) {
      await tx.applicationIdentityProvider.createMany({
        data: refs.providerIds.map((providerId) => ({
          applicationId,
          providerId,
          isDefault: providerId === data.identityProviders.defaultProviderId,
          isUnknownDomainFallback: providerId === data.identityProviders.unknownDomainProviderId,
        })),
      });
    }
    if (data.token.claims.length) {
      await tx.applicationClaim.createMany({ data: data.token.claims.map((c) => ({ applicationId, ...c })) });
    }
    if (data.saml && refs.saml) {
      const settings = {
        entityId: refs.saml.entityId,
        acsUrl: refs.saml.acsUrl,
        metadataXml: data.saml.metadataXml,
        nameIdFormat: data.saml.nameIdFormat,
        attributes: data.saml.attributes,
        requireSignedAuthnRequests: data.saml.requireSignedAuthnRequests,
        signResponse: data.saml.signResponse,
      };
      await tx.samlServiceProvider.upsert({ where: { applicationId }, create: { applicationId, ...settings }, update: settings });
    } else {
      await tx.samlServiceProvider.deleteMany({ where: { applicationId } });
    }
  }

  async createOAuthClient(applicationId: string, hydraClientId: string, mirror: OAuthClientMirror, uris: ClientUris) {
    const oc = await this.tx.oAuthClient.create({ data: { applicationId, ...mirror, hydraClientId }, select: { id: true } });
    await this.writeUris(oc.id, uris);
    return oc;
  }

  async updateOAuthClient(oauthClientId: string, mirror: OAuthClientMirror, uris: ClientUris) {
    await this.tx.oAuthClient.update({ where: { id: oauthClientId }, data: mirror });
    await this.tx.redirectUri.deleteMany({ where: { oauthClientId } });
    await this.tx.postLogoutRedirectUri.deleteMany({ where: { oauthClientId } });
    await this.writeUris(oauthClientId, uris);
  }

  async supersedeActiveCredentials(oauthClientId: string) {
    await this.tx.clientCredential.updateMany({
      where: { oauthClientId, status: "ACTIVE" },
      data: { status: "SUPERSEDED", supersededAt: new Date() },
    });
  }

  async addCredential(oauthClientId: string, credential: CredentialDescriptor, createdById: string | null) {
    await this.tx.clientCredential.create({ data: { oauthClientId, ...credential, createdById } });
  }

  async replacePermissions(applicationId: string, permissionIds: string[]) {
    await this.tx.applicationPermission.deleteMany({ where: { applicationId } });
    if (permissionIds.length)
      await this.tx.applicationPermission.createMany({ data: permissionIds.map((permissionId) => ({ applicationId, permissionId })) });
  }

  async deleteApplication(id: string) {
    await this.tx.application.delete({ where: { id } });
  }

  async recordHistory(actor: Actor, applicationId: string, snapshot: unknown, changeSummary: string) {
    await recordHistory(this.tx, actor, "APPLICATION", applicationId, snapshot, changeSummary);
  }

  audit(actor: Actor, entry: AuditEntry) {
    return audit(this.tx, actor, entry);
  }

  private async writeUris(oauthClientId: string, uris: ClientUris) {
    if (uris.redirectUris.length) await this.tx.redirectUri.createMany({ data: uris.redirectUris.map((uri) => ({ oauthClientId, uri })) });
    if (uris.postLogoutRedirectUris.length) {
      await this.tx.postLogoutRedirectUri.createMany({ data: uris.postLogoutRedirectUris.map((uri) => ({ oauthClientId, uri })) });
    }
  }
}
