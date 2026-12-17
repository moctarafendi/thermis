// Prisma implementations of the federated-identity search and the client-owner lookup.
import type { ClientOwnerLookup, FederatedIdentityRepository } from "../../application/security/ports.js";
import { looksLikeSubjectId, type FederatedIdentityView } from "../../domain/security/security.js";
import type { Db } from "../../lib/prisma.js";

const withProvider = { provider: { select: { name: true, type: true } } } as const;

export class PrismaFederatedIdentityRepository implements FederatedIdentityRepository {
  constructor(private readonly db: Db) {}

  findById(id: string): Promise<FederatedIdentityView | null> {
    return this.db.federatedIdentity.findUnique({ where: { id }, include: withProvider });
  }

  search(q: string | undefined, limit: number): Promise<FederatedIdentityView[]> {
    return this.db.federatedIdentity.findMany({
      where: q
        ? {
            OR: [
              { email: { contains: q, mode: "insensitive" } },
              { displayName: { contains: q, mode: "insensitive" } },
              ...(looksLikeSubjectId(q) ? [{ id: q }] : []),
            ],
          }
        : {},
      include: withProvider,
      orderBy: { lastLoginAt: "desc" },
      take: limit,
    });
  }
}

export class PrismaClientOwnerLookup implements ClientOwnerLookup {
  constructor(private readonly db: Db) {}

  async findByClientId(hydraClientId: string) {
    const oc = await this.db.oAuthClient.findUnique({ where: { hydraClientId }, include: { application: { select: { name: true } } } });
    return oc ? { applicationId: oc.applicationId, applicationName: oc.application.name } : null;
  }
}
