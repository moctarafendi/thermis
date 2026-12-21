// Composition root (≈ the service registrations in Program.cs / Startup.ConfigureServices).
// The only place that picks concrete implementations for the ports in src/application.
// Modules not yet moved to the layered structure still receive AppContext directly.
import { noTokenCacheInvalidation, type TokenCacheInvalidation } from "./application/common/ports.js";
import { ApplicationCommandService } from "./application/applications/application-command.service.js";
import { ApplicationProvisioner } from "./application/applications/application-provisioner.js";
import { ApplicationQueryService } from "./application/applications/application-query.service.js";
import { AuditLogQueryService } from "./application/audit/audit-log-query.service.js";
import { AdministratorService } from "./application/administrators/administrator.service.js";
import { LocalAccountService } from "./application/administrators/local-account.service.js";
import { SessionService } from "./application/security/session.service.js";
import { SigningKeyService } from "./application/security/signing-key.service.js";
import { TokenService } from "./application/security/token.service.js";
import { DashboardQueryService } from "./application/dashboard/dashboard-query.service.js";
import { AdminSignInService } from "./application/auth/admin-sign-in.service.js";
import { LoginPageService } from "./application/login-support/login-page.service.js";
import { LocalMfaService } from "./application/login-support/local-mfa.service.js";
import { SignInService } from "./application/login-support/sign-in.service.js";
import { TokenHookService } from "./application/login-support/token-hook.service.js";
import type { InternalServices } from "./api/controllers/internal.controller.js";
import { ReconciliationService } from "./application/reconciliation/reconciliation.service.js";
import { DataRetentionService, DEFAULT_RETENTION_OPTIONS } from "./application/retention/data-retention.service.js";
import { ApiResourceService } from "./application/catalog/api-resource.service.js";
import { ScopeService } from "./application/catalog/scope.service.js";
import { TokenPolicyService } from "./application/catalog/token-policy.service.js";
import { EmailDomainService } from "./application/email-domains/email-domain.service.js";
import { IdentityProviderCommandService } from "./application/identity-providers/identity-provider-command.service.js";
import { IdentityProviderQueryService } from "./application/identity-providers/identity-provider-query.service.js";
import type { IdentityProviderOptions } from "./application/identity-providers/ports.js";
import { ProviderHealthService } from "./application/identity-providers/provider-health.service.js";
import { ProviderMetadataResolver } from "./application/identity-providers/provider-metadata.resolver.js";
import type { AppContext } from "./context.js";
import { dummyPasswordHash, hashPassword, verifyPassword } from "./security/password.js";
import { newSessionToken, sha256 } from "./http/middleware.js";
import { GatewayOidcEndpointsProvider } from "./infrastructure/oidc/oidc-endpoints.provider.js";
import { backchannelAllowsHttp, OpenIdAdminOidcClient } from "./infrastructure/oidc/openid-admin-oidc-client.js";
import { ServerKitOidcProviderProbe } from "./infrastructure/oidc/server-kit-oidc-provider-probe.js";
import { PrismaAdministratorRepository } from "./infrastructure/persistence/prisma-administrator.repository.js";
import { PrismaDashboardReadModel } from "./infrastructure/persistence/prisma-dashboard.read-model.js";
import { PrismaAdminSessionRepository, PrismaLoginTransactionStore } from "./infrastructure/persistence/prisma-admin-sign-in.repository.js";
import { DirectoryLookup } from "./infrastructure/microsoft-graph/directory-lookup.js";
import { PrismaLoginSupportRepository } from "./infrastructure/persistence/prisma-login-support.repository.js";
import { PrismaLocalMfaRepository } from "./infrastructure/persistence/prisma-local-mfa.repository.js";
import { prismaHistoryStore } from "./infrastructure/persistence/prisma-password-history.store.js";
import { TokenIssuanceBuffer } from "./infrastructure/persistence/token-issuance-buffer.js";
import { PrismaApiResourceRepository } from "./infrastructure/persistence/prisma-api-resource.repository.js";
import { PrismaApplicationRepository } from "./infrastructure/persistence/prisma-application.repository.js";
import type { SamlBridgeSettings } from "./domain/applications/saml.js";
import { PrismaAuditLogRepository } from "./infrastructure/persistence/prisma-audit-log.repository.js";
import { PrismaAuditTrail } from "./infrastructure/persistence/prisma-audit-trail.js";
import { PrismaEmailDomainRepository } from "./infrastructure/persistence/prisma-email-domain.repository.js";
import { PrismaLocalAccountRepository } from "./infrastructure/persistence/prisma-local-account.repository.js";
import {
  PrismaClientOwnerLookup,
  PrismaFederatedIdentityRepository,
} from "./infrastructure/persistence/prisma-federated-identity.repository.js";
import { PrismaIdentityProviderRepository } from "./infrastructure/persistence/prisma-identity-provider.repository.js";
import { PrismaReconciliationRepository } from "./infrastructure/persistence/prisma-reconciliation.repository.js";
import { PrismaRetentionRepository } from "./infrastructure/persistence/prisma-retention.repository.js";
import { PrismaScopeRepository } from "./infrastructure/persistence/prisma-scope.repository.js";
import { PrismaTokenPolicyRepository } from "./infrastructure/persistence/prisma-token-policy.repository.js";

export interface ApplicationServices {
  queries: ApplicationQueryService;
  commands: ApplicationCommandService;
}

export function createApplicationServices(ctx: AppContext): ApplicationServices {
  const repository = new PrismaApplicationRepository(ctx.db);
  const auditTrail = new PrismaAuditTrail(ctx.db);
  const oidc = new GatewayOidcEndpointsProvider(ctx.hydra);
  const samlBridge = samlBridgeSettings(ctx);
  const queries = new ApplicationQueryService(repository, ctx.hydra, oidc, samlBridge, ctx.env.ADMIN_PORTAL_CLIENT_ID);
  const provisioner = new ApplicationProvisioner(repository, ctx.hydra, auditTrail, ctx.logger);
  const commands = new ApplicationCommandService(
    repository,
    ctx.hydra,
    auditTrail,
    provisioner,
    queries,
    ctx.logger,
    samlBridge,
    tokenCacheInvalidation(ctx),
    ctx.env.ADMIN_PORTAL_CLIENT_ID,
  );
  return { queries, commands };
}

/** SAML bridge addresses, or null when SAML applications cannot be registered (not configured). */
/** Revocation markers for the gateway's shared token cache, or nothing when no store is configured. */
function tokenCacheInvalidation(ctx: AppContext): TokenCacheInvalidation {
  return ctx.tokenCacheRevocations ?? noTokenCacheInvalidation;
}

function samlBridgeSettings(ctx: AppContext): SamlBridgeSettings | null {
  const { SAML_BRIDGE_PUBLIC_URL: publicUrl, SAML_BRIDGE_JWKS_URI: jwksUri } = ctx.env;
  return publicUrl && jwksUri ? { publicUrl, jwksUri } : null;
}

export interface IdentityProviderServices {
  queries: IdentityProviderQueryService;
  commands: IdentityProviderCommandService;
  health: ProviderHealthService;
}

/** Identity-provider settings from the environment (≈ binding IOptions from appsettings). */
export function identityProviderOptions(env: AppContext["env"]): IdentityProviderOptions {
  return {
    authAppPublicUrl: env.AUTH_APP_PUBLIC_URL,
    adapters: {
      allowInsecure: env.ALLOW_INSECURE_DISCOVERY,
      genericHostAllowlist: env.DISCOVERY_HOST_ALLOWLIST.split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    },
  };
}

export function createIdentityProviderServices(ctx: AppContext): IdentityProviderServices {
  const options = identityProviderOptions(ctx.env);
  const repository = new PrismaIdentityProviderRepository(ctx.db);
  const probe = new ServerKitOidcProviderProbe();
  const metadata = new ProviderMetadataResolver(probe, options.adapters);
  const queries = new IdentityProviderQueryService(repository, options);
  const commands = new IdentityProviderCommandService(repository, metadata, ctx.vault, new PrismaAuditTrail(ctx.db), queries, ctx.logger);
  const health = new ProviderHealthService(repository, metadata, probe, ctx.vault, queries, ctx.logger);
  return { queries, commands, health };
}

export function createEmailDomainService(ctx: AppContext): EmailDomainService {
  return new EmailDomainService(new PrismaEmailDomainRepository(ctx.db));
}

export interface CatalogServices {
  scopes: ScopeService;
  apiResources: ApiResourceService;
  tokenPolicies: TokenPolicyService;
}

export function createCatalogServices(ctx: AppContext): CatalogServices {
  return {
    scopes: new ScopeService(new PrismaScopeRepository(ctx.db)),
    apiResources: new ApiResourceService(new PrismaApiResourceRepository(ctx.db)),
    tokenPolicies: new TokenPolicyService(new PrismaTokenPolicyRepository(ctx.db)),
  };
}

export function createAuditLogQueryService(ctx: AppContext): AuditLogQueryService {
  return new AuditLogQueryService(new PrismaAuditLogRepository(ctx.db));
}

/** Used by the API (endpoints + scheduled run) and by `yarn reconcile`. Restores go through the normal application update. */
export function createReconciliationService(ctx: AppContext): ReconciliationService {
  return new ReconciliationService(new PrismaReconciliationRepository(ctx.db), ctx.hydra, createApplicationServices(ctx).commands);
}

export function createDataRetentionService(ctx: AppContext): DataRetentionService {
  const deleted = ctx.metrics?.counter("thermis_retention_deleted_rows_total", "Rows deleted by the data-retention job, by table.");
  return new DataRetentionService(
    new PrismaRetentionRepository(ctx.db),
    { shortDays: ctx.env.DATA_RETENTION_SHORT_DAYS, longDays: ctx.env.DATA_RETENTION_LONG_DAYS },
    DEFAULT_RETENTION_OPTIONS,
    (table, rows) => deleted?.inc({ table }, rows),
  );
}

export interface AdministratorServices {
  administrators: AdministratorService;
  localAccounts: LocalAccountService;
  localMfa: LocalMfaService;
}

export function createAdministratorServices(ctx: AppContext): AdministratorServices {
  return {
    administrators: new AdministratorService(new PrismaAdministratorRepository(ctx.db)),
    localAccounts: new LocalAccountService(new PrismaLocalAccountRepository(ctx.db), { hash: hashPassword }),
    localMfa: createLocalMfaService(ctx),
  };
}

/** Local-account MFA; shared wiring of the login app's internal API and the management API. */
export function createLocalMfaService(ctx: AppContext): LocalMfaService {
  return new LocalMfaService(new PrismaLocalMfaRepository(ctx.db), ctx.vault, ctx.hydra, lockoutPolicy(ctx), ctx.env.LOCAL_ACCOUNT_MFA);
}

const lockoutPolicy = (ctx: AppContext) => ({
  maxFailedSignIns: ctx.env.LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS,
  lockMinutes: ctx.env.LOCAL_ACCOUNT_LOCKOUT_MINUTES,
});

/** Hydra-backed key, token and session operations; Hydra itself is passed as each narrow port. */
export function createSecurityServices(ctx: AppContext) {
  const auditTrail = new PrismaAuditTrail(ctx.db);
  return {
    keys: new SigningKeyService(ctx.hydra, auditTrail),
    tokens: new TokenService(ctx.hydra, new PrismaClientOwnerLookup(ctx.db), auditTrail, tokenCacheInvalidation(ctx)),
    sessions: new SessionService(ctx.hydra, new PrismaFederatedIdentityRepository(ctx.db), auditTrail, tokenCacheInvalidation(ctx)),
  };
}

export function createDashboardQueryService(ctx: AppContext): DashboardQueryService {
  return new DashboardQueryService(new PrismaDashboardReadModel(ctx.db), ctx.hydra);
}

/** Administrator sign-in (BFF). One OIDC client per app instance: it caches Hydra's discovery for 5 minutes. */
export function createAdminSignInService(ctx: AppContext): AdminSignInService {
  const oidc = new OpenIdAdminOidcClient(ctx.hydra, {
    clientId: ctx.env.ADMIN_PORTAL_CLIENT_ID,
    clientSecret: ctx.env.ADMIN_PORTAL_CLIENT_SECRET,
    redirectUri: `${ctx.env.PORTAL_ORIGIN}/api/auth/callback`,
    hydraPublicUrl: ctx.env.HYDRA_PUBLIC_URL,
    allowInsecure: backchannelAllowsHttp(ctx.env.HYDRA_PUBLIC_URL),
  });
  const tokens = {
    create: () => {
      const token = newSessionToken();
      return { token, hash: sha256(token) };
    },
  };
  return new AdminSignInService(
    oidc,
    new PrismaLoginTransactionStore(ctx.db),
    new PrismaAdminSessionRepository(ctx.db),
    tokens,
    ctx.env.SESSION_TTL_MINUTES * 60_000,
    ctx.logger,
    ctx.env.ADMIN_LOGIN_TRANSACTION_SECONDS * 1000,
  );
}

/** The private API of the login app and Hydra's token hook. */
export function createInternalServices(ctx: AppContext): InternalServices {
  const repository = new PrismaLoginSupportRepository(ctx.db);
  const directory = new DirectoryLookup(ctx.logger.child({ component: "directory-lookup" }), ctx.env.DIRECTORY_LOOKUP_TIMEOUT_MS);
  const tokenStats = ctx.tokenStats ?? new TokenIssuanceBuffer(ctx.db, ctx.logger).start();
  const lockout = lockoutPolicy(ctx);
  const localMfa = createLocalMfaService(ctx);
  return {
    loginPage: new LoginPageService(
      repository,
      ctx.vault,
      directory,
      ctx.env.ALLOW_INSECURE_DISCOVERY,
      ctx.logger,
      ctx.env.ADMIN_PORTAL_CLIENT_ID,
    ),
    signIn: new SignInService(repository, { verify: verifyPassword, dummyHash: dummyPasswordHash }, lockout, localMfa),
    localMfa,
    tokenHook: new TokenHookService(repository, tokenStats),
    saml: { serviceProviders: () => createApplicationServices(ctx).queries.samlServiceProviders() },
    passwordHistory: {
      store: prismaHistoryStore(ctx.db),
      config: {
        apiSecret: ctx.env.PASSWORD_HISTORY_API_SECRET,
        pepper: ctx.env.PASSWORD_HISTORY_PEPPER,
        limit: ctx.env.PASSWORD_HISTORY_LIMIT,
        validMonths: ctx.env.PASSWORD_HISTORY_VALID_MONTHS,
      },
    },
  };
}
