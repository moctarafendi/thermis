// Prisma implementation of the login-support repository (queries moved unchanged from the old router).
import type {
  AuthEventType,
  CatalogScopeRow,
  ConsentContextRow,
  EmailDomainRoute,
  LocalAccountRow,
  LoginContextRow,
  LoginSupportRepository,
  ProviderConfigRow,
} from "../../application/login-support/ports.js";
import type { ClientPolicy } from "../../domain/token-hook/token-hook.js";
import type { Db, Prisma } from "../../lib/prisma.js";

const localAccountColumns = {
  id: true,
  email: true,
  displayName: true,
  passwordHash: true,
  status: true,
  failedAttempts: true,
  lockedUntil: true,
  totpEnabledAt: true,
} as const;

export class PrismaLoginSupportRepository implements LoginSupportRepository {
  constructor(private readonly db: Db) {}

  async findLoginContext(clientId: string): Promise<LoginContextRow | null> {
    const oc = await this.db.oAuthClient.findUnique({
      where: { hydraClientId: clientId },
      include: {
        application: {
          include: {
            identityProviders: {
              include: { provider: { include: { _count: { select: { emailDomains: { where: { isActive: true } } } } } } },
              orderBy: { provider: { displayOrder: "asc" } },
            },
          },
        },
      },
    });
    if (!oc) return null;
    const app = oc.application;
    return {
      application: { id: app.id, name: app.name, status: app.status, type: app.type, requirePkce: app.requirePkce, logoUrl: app.logoUrl },
      providers: app.identityProviders.map((p) => ({
        id: p.provider.id,
        slug: p.provider.slug,
        name: p.provider.name,
        type: p.provider.type,
        status: p.provider.status,
        loginButtonLabel: p.provider.loginButtonLabel,
        isDefault: p.isDefault,
        isUnknownDomainFallback: p.isUnknownDomainFallback,
        passwordResetUrl: p.provider.passwordResetUrl,
        activeEmailDomains: p.provider._count.emailDomains,
      })),
    };
  }

  findEmailDomainRoute(domain: string): Promise<EmailDomainRoute | null> {
    return this.db.emailDomain.findUnique({
      where: { domain },
      include: { provider: { include: { oidc: true, entraId: true, azureB2c: true, externalId: true } } },
    });
  }

  async findDomainProvider(domain: string) {
    const row = await this.db.emailDomain.findUnique({
      where: { domain },
      select: { provider: { select: { id: true, changePasswordUrl: true } } },
    });
    return row ? row.provider : null;
  }

  async findDefaultB2cChangePassword() {
    const b2c = await this.db.identityProvider.findFirst({
      where: { type: "AZURE_AD_B2C", status: "ACTIVE", AND: [{ changePasswordUrl: { not: null } }, { changePasswordUrl: { not: "" } }] },
      orderBy: [{ displayOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true, changePasswordUrl: true },
    });
    return b2c?.changePasswordUrl ? { id: b2c.id, changePasswordUrl: b2c.changePasswordUrl } : null;
  }

  findProviderBySlug(slug: string): Promise<ProviderConfigRow | null> {
    return this.db.identityProvider.findUnique({
      where: { slug },
      include: { oidc: true, entraId: true, azureB2c: true, externalId: true, claimMappings: true },
    });
  }

  async findConsentContext(clientId: string): Promise<ConsentContextRow | null> {
    const oc = await this.db.oAuthClient.findUnique({
      where: { hydraClientId: clientId },
      include: { application: { include: { claims: true, scopes: { include: { scope: true } } } } },
    });
    if (!oc) return null;
    return {
      application: { id: oc.application.id, name: oc.application.name, status: oc.application.status, logoUrl: oc.application.logoUrl },
      claims: oc.application.claims.map((c) => ({ claimName: c.claimName, source: c.source, value: c.value, target: c.target })),
    };
  }

  async listCatalogScopes(): Promise<CatalogScopeRow[]> {
    const scopes = await this.db.scope.findMany({ include: { apiResource: true } });
    return scopes.map((s) => ({
      name: s.name,
      displayName: s.displayName,
      description: s.description,
      kind: s.kind,
      claims: s.claims,
      showInConsent: s.showInConsent,
      apiResourceName: s.apiResource?.name ?? null,
    }));
  }

  async upsertFederatedIdentity(i: {
    providerId: string;
    upstreamSubject: string;
    email: string | null;
    displayName: string | null;
    profile: Record<string, unknown> | undefined;
    at: Date;
  }): Promise<string> {
    const profileClaims = i.profile ? (JSON.parse(JSON.stringify(i.profile)) as Prisma.InputJsonValue) : undefined;
    const identity = await this.db.federatedIdentity.upsert({
      where: { providerId_upstreamSubject: { providerId: i.providerId, upstreamSubject: i.upstreamSubject } },
      create: {
        providerId: i.providerId,
        upstreamSubject: i.upstreamSubject,
        email: i.email,
        displayName: i.displayName,
        profileClaims,
        lastLoginAt: i.at,
      },
      update: { email: i.email, displayName: i.displayName, profileClaims, lastLoginAt: i.at },
    });
    return identity.id;
  }

  async findFederatedIdentity(id: string) {
    const identity = await this.db.federatedIdentity.findUnique({ where: { id }, include: { provider: { select: { type: true } } } });
    return identity
      ? {
          providerId: identity.providerId,
          providerType: identity.provider.type,
          upstreamSubject: identity.upstreamSubject,
          profileClaims: identity.profileClaims,
          email: identity.email,
          displayName: identity.displayName,
        }
      : null;
  }

  findLocalAccountById(id: string): Promise<LocalAccountRow | null> {
    return this.db.localAccount.findUnique({ where: { id }, select: localAccountColumns });
  }

  findLocalAccountByEmail(email: string): Promise<LocalAccountRow | null> {
    return this.db.localAccount.findUnique({ where: { email }, select: localAccountColumns });
  }

  async setSignInState(accountId: string, state: { failedAttempts: number; lockedUntil: Date | null }): Promise<void> {
    await this.db.localAccount.update({ where: { id: accountId }, data: state });
  }

  async findLocalProviderId(): Promise<string | null> {
    return (await this.db.identityProvider.findFirst({ where: { type: "LOCAL", status: "ACTIVE" }, select: { id: true } }))?.id ?? null;
  }

  async recordAuthEvent(e: {
    type: AuthEventType;
    clientId: string | null;
    providerId: string | null;
    subject: string | null;
    reason: string | null;
  }): Promise<void> {
    await this.db.authEvent.create({ data: e });
  }

  async markFederationTransactionUsed(id: string, expiresAt: Date): Promise<boolean> {
    // INSERT ... ON CONFLICT DO NOTHING: of two concurrent callbacks with the same transaction, one wins.
    const { count } = await this.db.federationTransactionUse.createMany({ data: [{ id, expiresAt }], skipDuplicates: true });
    return count === 1;
  }

  async purgeExpiredFederationTransactions(now: Date): Promise<void> {
    await this.db.federationTransactionUse.deleteMany({ where: { expiresAt: { lt: now } } });
  }

  async findClientPolicy(clientId: string): Promise<ClientPolicy | null> {
    const oc = await this.db.oAuthClient.findUnique({
      where: { hydraClientId: clientId },
      include: { application: { include: { permissions: { include: { permission: true } }, claims: true } } },
    });
    if (!oc) return null;
    return {
      applicationId: oc.applicationId,
      status: oc.application.status,
      permissions: oc.application.permissions.map((p) => p.permission.name).sort(),
      staticClaims: oc.application.claims
        .filter((c) => c.source === "STATIC")
        .map((c) => ({ claimName: c.claimName, value: c.value, target: c.target })),
    };
  }
}
