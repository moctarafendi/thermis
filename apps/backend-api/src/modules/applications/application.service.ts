import { randomBytes } from "node:crypto";
import {
  APPLICATION_PROFILES,
  type ApplicationData,
  type ApplicationDetail,
  type ApplicationSummary,
  type GrantType,
  type AuthMethod,
  type IssuedCredentials,
  type OidcEndpoints,
  type Paginated,
} from "@thermis/shared";
import type { z } from "zod";
import type { applicationListQuerySchema } from "@thermis/shared";
import type { Actor, AppContext } from "../../context.js";
import {
  buildHydraClient,
  buildLifespans,
  canonicalClient,
  describeDrift,
  hashClient,
  parseGoDuration,
  type EffectiveTokenSettings,
} from "../../hydra/client-mapper.js";
import type { HydraDiscovery, OAuth2Client } from "../../hydra/hydra-admin.js";
import { AppError } from "../../lib/errors.js";
import type { Prisma, Tx } from "../../lib/prisma.js";
import { diff } from "../../security/redact.js";
import { audit, auditFailure, recordHistory } from "../audit/audit.service.js";

const SECRET_METHODS = new Set<AuthMethod>(["client_secret_basic", "client_secret_post"]);

const appInclude = {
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
} satisfies Prisma.ApplicationInclude;

type LoadedApp = Prisma.ApplicationGetPayload<{ include: typeof appInclude }>;

interface ResolvedRefs {
  scopeIds: string[];
  audienceIds: string[];
  audienceValues: string[];
  providerIds: string[];
  tokenPolicyId: string;
  token: EffectiveTokenSettings;
}

export class ApplicationService {
  constructor(private readonly ctx: AppContext) {}

  // ─────────────────────────────── queries ───────────────────────────────

  async list(q: z.output<typeof applicationListQuerySchema>): Promise<Paginated<ApplicationSummary>> {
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
    const [total, rows] = await this.ctx.db.$transaction([
      this.ctx.db.application.count({ where }),
      this.ctx.db.application.findMany({
        where,
        include: { oauthClient: true, identityProviders: { include: { provider: true } } },
        orderBy: { [q.sort]: q.order },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    return {
      page: q.page,
      pageSize: q.pageSize,
      total,
      items: rows.map((a) => ({
        id: a.id,
        name: a.name,
        clientId: a.oauthClient?.hydraClientId ?? null,
        type: a.type,
        environment: a.environment,
        businessDomain: a.businessDomain,
        owner: a.owner,
        status: a.status,
        grantTypes: a.oauthClient?.grantTypes ?? [],
        identityProviders: a.identityProviders.map((p) => ({ id: p.provider.id, name: p.provider.name, type: p.provider.type })),
        createdAt: a.createdAt.toISOString(),
        updatedAt: a.updatedAt.toISOString(),
      })),
    };
  }

  async get(id: string): Promise<ApplicationDetail> {
    const app = await this.load(id);
    const live = app.oauthClient ? await this.ctx.hydra.getClient(app.oauthClient.hydraClientId) : null;
    return this.toDetail(app, live, await this.endpoints());
  }

  async history(id: string) {
    await this.load(id);
    const rows = await this.ctx.db.configurationHistory.findMany({
      where: { entityType: "APPLICATION", entityId: id },
      orderBy: { version: "desc" },
      take: 100,
    });
    return rows.map((r) => ({
      id: r.id,
      version: r.version,
      changeSummary: r.changeSummary,
      changedByEmail: r.changedByEmail,
      createdAt: r.createdAt.toISOString(),
      snapshot: r.snapshot,
    }));
  }

  async activity(id: string) {
    const app = await this.load(id);
    const clientId = app.oauthClient?.hydraClientId;
    const [auditRows, authEvents] = await Promise.all([
      this.ctx.db.auditLog.findMany({ where: { targetType: "application", targetId: id }, orderBy: { createdAt: "desc" }, take: 100 }),
      clientId
        ? this.ctx.db.authEvent.findMany({ where: { clientId }, orderBy: { createdAt: "desc" }, take: 100 })
        : Promise.resolve([]),
    ]);
    return {
      audit: auditRows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
      authentication: authEvents.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
    };
  }

  // ─────────────────────────────── commands ───────────────────────────────

  /**
   * Registration saga:
   *   1. DB: application row (PROVISIONING) + assignments          (local tx)
   *   2. Hydra: create client, then set per-client token lifespans
   *   3. DB: OAuthClient mirror + credential metadata, status ACTIVE (local tx)
   * Any failure after step 2 deletes the Hydra client (compensation) and marks the
   * application FAILED so it can be fixed and re-saved, or deleted.
   */
  async create(data: ApplicationData, actor: Actor): Promise<IssuedCredentials> {
    const refs = await this.resolve(data);
    const app = await this.ctx.db.$transaction(async (tx) => {
      const created = await tx.application.create({
        data: {
          ...this.applicationColumns(data, refs),
          status: "PROVISIONING",
          createdById: actor.type === "ADMIN" ? actor.id : null,
        },
      });
      await this.writeAssignments(tx, created.id, data, refs);
      return created;
    });
    const { clientId, clientSecret } = await this.provision(app.id, data, refs, actor, "Application registered");
    const [detail, endpoints] = await Promise.all([this.get(app.id), this.endpoints()]);
    return { application: detail, clientId, clientSecret, endpoints };
  }

  private async provision(applicationId: string, data: ApplicationData, refs: ResolvedRefs, actor: Actor, summary: string) {
    const desired = buildHydraClient({ applicationId, data, audienceValues: refs.audienceValues, token: refs.token });
    let created: OAuth2Client;
    try {
      created = await this.ctx.hydra.createClient(desired);
    } catch (err) {
      await this.markFailed(applicationId, err);
      await auditFailure(this.ctx.db, actor, { action: "application.created", targetType: "application", targetId: applicationId, targetName: data.general.name }, err);
      throw err;
    }
    const clientId = created.client_id!;
    const clientSecret = SECRET_METHODS.has(data.oauth.tokenEndpointAuthMethod) ? (created.client_secret ?? null) : null;
    try {
      const final = await this.ctx.hydra.setLifespans(clientId, buildLifespans(refs.token));
      await this.ctx.db.$transaction(async (tx) => {
        const oc = await tx.oAuthClient.create({
          data: {
            applicationId,
            ...this.clientMirror(data, final),
            hydraClientId: clientId,
          },
        });
        await this.writeUris(tx, oc.id, data);
        await tx.clientCredential.create({
          data: this.credentialMetadata(oc.id, data, actor),
        });
        await tx.application.update({ where: { id: applicationId }, data: { status: "ACTIVE", statusReason: null } });
        await recordHistory(tx, actor, "APPLICATION", applicationId, this.snapshot(data, final), summary);
        await audit(tx, actor, {
          action: "application.created",
          targetType: "application",
          targetId: applicationId,
          targetName: data.general.name,
          details: { clientId, type: data.general.type, environment: data.general.environment, grantTypes: final.grant_types },
        });
      });
    } catch (err) {
      await this.ctx.hydra.deleteClient(clientId).catch((e) =>
        this.ctx.logger.error({ err: e, clientId }, "compensation failed: Hydra client left orphaned; reconciliation will report it"),
      );
      await this.markFailed(applicationId, err);
      await auditFailure(this.ctx.db, actor, { action: "application.created", targetType: "application", targetId: applicationId, targetName: data.general.name }, err);
      throw err;
    }
    return { clientId, clientSecret };
  }

  /**
   * Update saga: Hydra is updated first (it is the protocol source of truth); if the
   * subsequent DB transaction fails, the previous Hydra configuration is restored.
   */
  async update(id: string, data: ApplicationData, expectedVersion: number, actor: Actor): Promise<ApplicationDetail | IssuedCredentials> {
    const app = await this.load(id);
    if (app.version !== expectedVersion) throw AppError.versionConflict();
    if (app.type !== data.general.type) {
      throw AppError.validation([{ path: "general.type", message: "The application type cannot be changed. Register a new application instead." }]);
    }
    if (
      app.oauthClient &&
      SECRET_METHODS.has(data.oauth.tokenEndpointAuthMethod) !== SECRET_METHODS.has(app.oauthClient.tokenEndpointAuthMethod as AuthMethod)
    ) {
      // Switching between secret-based and key-based authentication would require issuing
      // (or silently orphaning) a secret outside the one-time display flow.
      throw AppError.validation([
        {
          path: "oauth.tokenEndpointAuthMethod",
          message: "Switching between client-secret and private_key_jwt authentication is not supported. Register a new application instead.",
        },
      ]);
    }
    const refs = await this.resolve(data);

    // A FAILED registration has no Hydra client yet: re-run provisioning.
    if (!app.oauthClient) {
      await this.ctx.db.$transaction(async (tx) => {
        const res = await tx.application.updateMany({
          where: { id, version: expectedVersion },
          data: { ...this.applicationColumns(data, refs), status: "PROVISIONING", version: { increment: 1 } },
        });
        if (res.count === 0) throw AppError.versionConflict();
        await this.writeAssignments(tx, id, data, refs);
      });
      const { clientId, clientSecret } = await this.provision(id, data, refs, actor, "Provisioning retried");
      return { application: await this.get(id), clientId, clientSecret, endpoints: await this.endpoints() };
    }

    const clientId = app.oauthClient.hydraClientId;
    const before = await this.ctx.hydra.getClient(clientId);
    if (!before) throw AppError.conflict("The OAuth client no longer exists in Hydra. Run reconciliation before editing.");

    const desired = buildHydraClient({ applicationId: id, data, audienceValues: refs.audienceValues, token: refs.token });
    let after: OAuth2Client;
    try {
      await this.ctx.hydra.replaceClient(clientId, { ...desired, client_id: clientId });
      after = await this.ctx.hydra.setLifespans(clientId, buildLifespans(refs.token));
    } catch (err) {
      await this.restoreHydra(clientId, before);
      await auditFailure(this.ctx.db, actor, { action: "application.updated", targetType: "application", targetId: id, targetName: app.name }, err);
      throw err;
    }

    const changes = [
      ...diff(this.businessSnapshot(app), this.businessSnapshotFromData(data, refs)),
      ...diff(canonicalClient(before), canonicalClient(after)).map((c) => ({ ...c, path: `hydra.${c.path}` })),
    ];
    try {
      await this.ctx.db.$transaction(async (tx) => {
        const res = await tx.application.updateMany({
          where: { id, version: expectedVersion },
          data: { ...this.applicationColumns(data, refs), version: { increment: 1 } },
        });
        if (res.count === 0) throw AppError.versionConflict();
        await this.writeAssignments(tx, id, data, refs);
        await tx.oAuthClient.update({ where: { id: app.oauthClient!.id }, data: this.clientMirror(data, after) });
        await tx.redirectUri.deleteMany({ where: { oauthClientId: app.oauthClient!.id } });
        await tx.postLogoutRedirectUri.deleteMany({ where: { oauthClientId: app.oauthClient!.id } });
        await this.writeUris(tx, app.oauthClient!.id, data);
        if (data.oauth.tokenEndpointAuthMethod === "private_key_jwt") {
          const current = app.oauthClient!.credentials.find((c) => c.status === "ACTIVE");
          const keyIds = (data.oauth.jwks?.keys ?? []).map((k) => k.kid);
          if (!current || current.kind !== "PRIVATE_KEY_JWT" || current.jwksUri !== (data.oauth.jwksUri || null) || current.keyIds.join() !== keyIds.join()) {
            await tx.clientCredential.updateMany({ where: { oauthClientId: app.oauthClient!.id, status: "ACTIVE" }, data: { status: "SUPERSEDED", supersededAt: new Date() } });
            await tx.clientCredential.create({ data: this.credentialMetadata(app.oauthClient!.id, data, actor) });
          }
        }
        await recordHistory(tx, actor, "APPLICATION", id, this.snapshot(data, after), summarize(changes));
        await audit(tx, actor, {
          action: "application.updated",
          targetType: "application",
          targetId: id,
          targetName: data.general.name,
          details: { changes },
        });
        if (changes.some((c) => c.path.startsWith("hydra.lifespans") || c.path === "hydra.access_token_strategy" || c.path === "hydra.skip_consent")) {
          await audit(tx, actor, {
            action: "authentication_configuration.changed",
            targetType: "application",
            targetId: id,
            targetName: data.general.name,
            details: { changes: changes.filter((c) => c.path.startsWith("hydra.")) },
          });
        }
      });
    } catch (err) {
      await this.restoreHydra(clientId, before);
      if (!(err instanceof AppError && err.code === "VERSION_CONFLICT")) {
        await auditFailure(this.ctx.db, actor, { action: "application.updated", targetType: "application", targetId: id, targetName: app.name }, err);
      }
      throw err;
    }
    return this.get(id);
  }

  async delete(id: string, actor: Actor): Promise<void> {
    const app = await this.load(id);
    if (app.oauthClient) await this.ctx.hydra.deleteClient(app.oauthClient.hydraClientId);
    await this.ctx.db.$transaction(async (tx) => {
      await recordHistory(tx, actor, "APPLICATION", id, { deleted: true, name: app.name, clientId: app.oauthClient?.hydraClientId ?? null }, "Application deleted");
      await tx.application.delete({ where: { id } });
      await audit(tx, actor, {
        action: "application.deleted",
        targetType: "application",
        targetId: id,
        targetName: app.name,
        details: { clientId: app.oauthClient?.hydraClientId ?? null },
      });
    });
  }

  /**
   * Hydra has no "disabled" flag for clients. Disabling is enforced by Thermis:
   *   - the Hydra token hook returns 403 for every grant of a disabled client
   *   - the login/consent app rejects authorization requests from it
   *   - existing access tokens and consent sessions are revoked in Hydra
   */
  async disable(id: string, reason: string | undefined, actor: Actor): Promise<{ warnings: string[] }> {
    const app = await this.load(id);
    if (app.status !== "ACTIVE") throw AppError.conflict(`Only active applications can be disabled (current status: ${app.status})`);
    await this.ctx.db.$transaction(async (tx) => {
      await tx.application.update({ where: { id }, data: { status: "DISABLED", statusReason: reason || null, disabledAt: new Date(), version: { increment: 1 } } });
      await audit(tx, actor, { action: "application.disabled", targetType: "application", targetId: id, targetName: app.name, details: { reason } });
    });
    const warnings: string[] = [];
    if (app.oauthClient) {
      const clientId = app.oauthClient.hydraClientId;
      await this.ctx.hydra.deleteClientTokens(clientId).catch((e: Error) => warnings.push(`Access tokens were not revoked: ${e.message}`));
      await this.ctx.hydra.revokeConsentSessions({ client: clientId, all: true }).catch((e: Error) => warnings.push(`Consent sessions were not revoked: ${e.message}`));
    }
    return { warnings };
  }

  async enable(id: string, actor: Actor): Promise<void> {
    const app = await this.load(id);
    if (app.status !== "DISABLED") throw AppError.conflict(`Only disabled applications can be enabled (current status: ${app.status})`);
    await this.ctx.db.$transaction(async (tx) => {
      await tx.application.update({ where: { id }, data: { status: "ACTIVE", statusReason: null, disabledAt: null, version: { increment: 1 } } });
      await audit(tx, actor, { action: "application.enabled", targetType: "application", targetId: id, targetName: app.name });
    });
  }

  /**
   * Hydra stores a single (hashed) secret per client, so rotation is an immediate
   * replacement: the previous secret stops working as soon as this call returns.
   * The new secret is returned once and never persisted by Thermis.
   */
  async rotateSecret(id: string, actor: Actor): Promise<{ clientId: string; clientSecret: string }> {
    const app = await this.load(id);
    const oc = app.oauthClient;
    if (!oc) throw AppError.conflict("Application has no OAuth client");
    if (!SECRET_METHODS.has(oc.tokenEndpointAuthMethod as AuthMethod)) {
      throw AppError.conflict(
        oc.tokenEndpointAuthMethod === "none"
          ? "Public clients have no client secret"
          : "This client authenticates with private_key_jwt; rotate keys by updating its JWKS",
      );
    }
    const clientSecret = randomBytes(48).toString("base64url");
    try {
      await this.ctx.hydra.patchClient(oc.hydraClientId, [{ op: "replace", path: "/client_secret", value: clientSecret }]);
    } catch (err) {
      await auditFailure(this.ctx.db, actor, { action: "client_secret.rotated", targetType: "application", targetId: id, targetName: app.name }, err);
      throw err;
    }
    await this.ctx.db.$transaction(async (tx) => {
      await tx.clientCredential.updateMany({ where: { oauthClientId: oc.id, status: "ACTIVE" }, data: { status: "SUPERSEDED", supersededAt: new Date() } });
      await tx.clientCredential.create({ data: { oauthClientId: oc.id, kind: "CLIENT_SECRET", createdById: actor.id } });
      await audit(tx, actor, { action: "client_secret.rotated", targetType: "application", targetId: id, targetName: app.name, details: { clientId: oc.hydraClientId } });
    });
    return { clientId: oc.hydraClientId, clientSecret };
  }

  async setPermissions(id: string, permissionIds: string[], actor: Actor) {
    const app = await this.load(id);
    const found = await this.ctx.db.resourcePermission.findMany({ where: { id: { in: permissionIds } }, select: { id: true, name: true } });
    if (found.length !== new Set(permissionIds).size) throw AppError.validation([{ path: "permissionIds", message: "Unknown permission" }]);
    await this.ctx.db.$transaction(async (tx) => {
      await tx.applicationPermission.deleteMany({ where: { applicationId: id } });
      if (found.length) await tx.applicationPermission.createMany({ data: found.map((p) => ({ applicationId: id, permissionId: p.id })) });
      await audit(tx, actor, {
        action: "application.permissions_updated",
        targetType: "application",
        targetId: id,
        targetName: app.name,
        details: { permissions: found.map((p) => p.name) },
      });
    });
    return this.get(id);
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  private async load(id: string): Promise<LoadedApp> {
    const app = await this.ctx.db.application.findUnique({ where: { id }, include: appInclude });
    if (!app) throw AppError.notFound("Application");
    return app;
  }

  private async restoreHydra(clientId: string, before: OAuth2Client) {
    try {
      const { client_secret: _s, created_at: _c, updated_at: _u, registration_access_token: _r, ...rest } = before;
      await this.ctx.hydra.replaceClient(clientId, rest);
      await this.ctx.hydra.setLifespans(clientId, {
        authorization_code_grant_access_token_lifespan: before.authorization_code_grant_access_token_lifespan,
        authorization_code_grant_id_token_lifespan: before.authorization_code_grant_id_token_lifespan,
        authorization_code_grant_refresh_token_lifespan: before.authorization_code_grant_refresh_token_lifespan,
        refresh_token_grant_access_token_lifespan: before.refresh_token_grant_access_token_lifespan,
        refresh_token_grant_id_token_lifespan: before.refresh_token_grant_id_token_lifespan,
        refresh_token_grant_refresh_token_lifespan: before.refresh_token_grant_refresh_token_lifespan,
        client_credentials_grant_access_token_lifespan: before.client_credentials_grant_access_token_lifespan,
      });
    } catch (err) {
      this.ctx.logger.error({ err, clientId }, "failed to restore previous Hydra client configuration; reconciliation will report drift");
    }
  }

  private async markFailed(id: string, err: unknown) {
    await this.ctx.db.application
      .update({ where: { id }, data: { status: "FAILED", statusReason: (err as Error)?.message?.slice(0, 500) ?? "Provisioning failed" } })
      .catch((e) => this.ctx.logger.error({ err: e, id }, "could not mark application as FAILED"));
  }

  /** Validates references against the catalog and computes effective token settings. */
  private async resolve(data: ApplicationData): Promise<ResolvedRefs> {
    const db = this.ctx.db;
    const issues: { path: string; message: string }[] = [];
    const [scopes, resources, providers, policy] = await Promise.all([
      db.scope.findMany({ where: { name: { in: data.oauth.scopes } }, include: { apiResource: true } }),
      db.apiResource.findMany({ where: { id: { in: data.oauth.audiences } } }),
      db.identityProvider.findMany({ where: { id: { in: data.identityProviders.providerIds } } }),
      data.token.tokenPolicyId
        ? db.tokenPolicy.findUnique({ where: { id: data.token.tokenPolicyId } })
        : db.tokenPolicy.findFirst({ where: { system: true }, orderBy: { createdAt: "asc" } }),
    ]);
    const knownScopes = new Set(scopes.map((s) => s.name));
    data.oauth.scopes.forEach((s, i) => {
      if (!knownScopes.has(s)) issues.push({ path: `oauth.scopes.${i}`, message: `Scope '${s}' is not defined in the scope catalog` });
    });
    for (const s of scopes) {
      if (s.apiResource && !s.apiResource.enabled) issues.push({ path: "oauth.scopes", message: `Scope '${s.name}' belongs to disabled API resource '${s.apiResource.name}'` });
    }
    data.oauth.audiences.forEach((a, i) => {
      const r = resources.find((x) => x.id === a);
      if (!r) issues.push({ path: `oauth.audiences.${i}`, message: "Unknown API resource" });
      else if (!r.enabled) issues.push({ path: `oauth.audiences.${i}`, message: `API resource '${r.name}' is disabled` });
    });
    data.identityProviders.providerIds.forEach((p, i) => {
      const prov = providers.find((x) => x.id === p);
      if (!prov) issues.push({ path: `identityProviders.providerIds.${i}`, message: "Unknown identity provider" });
      else if (prov.status === "DISABLED") issues.push({ path: `identityProviders.providerIds.${i}`, message: `'${prov.name}' is disabled` });
    });
    if (!policy) issues.push({ path: "token.tokenPolicyId", message: data.token.tokenPolicyId ? "Unknown token policy" : "No default token policy exists; run the seed" });
    if (issues.length) throw AppError.validation(issues);

    const p = policy!;
    const isM2M = data.general.type === "M2M";
    const token: EffectiveTokenSettings = {
      accessTokenTtl: data.token.accessTokenTtl ?? p.accessTokenTtl,
      idTokenTtl: data.token.idTokenTtl ?? p.idTokenTtl,
      refreshTokenTtl: data.token.refreshTokenTtl ?? p.refreshTokenTtl,
      clientCredentialsTtl: isM2M ? (data.token.accessTokenTtl ?? p.clientCredentialsTtl) : p.clientCredentialsTtl,
      issueRefreshToken: data.token.issueRefreshToken ?? (p.issueRefreshToken && data.oauth.grantTypes.includes("refresh_token")),
      accessTokenStrategy: (data.token.accessTokenStrategy ?? p.accessTokenStrategy) as "opaque" | "jwt",
    };
    if (token.issueRefreshToken && !data.oauth.grantTypes.includes("refresh_token")) token.issueRefreshToken = false;

    return {
      scopeIds: scopes.map((s) => s.id),
      audienceIds: resources.map((r) => r.id),
      audienceValues: data.oauth.audiences.map((a) => resources.find((r) => r.id === a)!.audience),
      providerIds: data.identityProviders.providerIds,
      tokenPolicyId: p.id,
      token,
    };
  }

  private applicationColumns(data: ApplicationData, refs: ResolvedRefs) {
    return {
      name: data.general.name,
      description: data.general.description || null,
      type: data.general.type,
      owner: data.general.owner,
      businessDomain: data.general.businessDomain,
      environment: data.general.environment,
      logoUrl: data.general.logoUrl || null,
      requirePkce: data.oauth.requirePkce,
      tokenPolicyId: refs.tokenPolicyId,
      accessTokenTtl: data.token.accessTokenTtl ?? null,
      idTokenTtl: data.token.idTokenTtl ?? null,
      refreshTokenTtl: data.token.refreshTokenTtl ?? null,
      issueRefreshToken: data.token.issueRefreshToken ?? null,
    };
  }

  private async writeAssignments(tx: Tx, applicationId: string, data: ApplicationData, refs: ResolvedRefs) {
    await tx.applicationScope.deleteMany({ where: { applicationId } });
    await tx.applicationAudience.deleteMany({ where: { applicationId } });
    await tx.applicationIdentityProvider.deleteMany({ where: { applicationId } });
    await tx.applicationClaim.deleteMany({ where: { applicationId } });
    if (refs.scopeIds.length) await tx.applicationScope.createMany({ data: refs.scopeIds.map((scopeId) => ({ applicationId, scopeId })) });
    if (refs.audienceIds.length) await tx.applicationAudience.createMany({ data: refs.audienceIds.map((apiResourceId) => ({ applicationId, apiResourceId })) });
    if (refs.providerIds.length) {
      await tx.applicationIdentityProvider.createMany({
        data: refs.providerIds.map((providerId) => ({ applicationId, providerId, isDefault: providerId === data.identityProviders.defaultProviderId })),
      });
    }
    if (data.token.claims.length) {
      await tx.applicationClaim.createMany({ data: data.token.claims.map((c) => ({ applicationId, ...c })) });
    }
  }

  private async writeUris(tx: Tx, oauthClientId: string, data: ApplicationData) {
    if (data.oauth.redirectUris.length) await tx.redirectUri.createMany({ data: data.oauth.redirectUris.map((uri) => ({ oauthClientId, uri })) });
    if (data.oauth.postLogoutRedirectUris.length) {
      await tx.postLogoutRedirectUri.createMany({ data: data.oauth.postLogoutRedirectUris.map((uri) => ({ oauthClientId, uri })) });
    }
  }

  private clientMirror(data: ApplicationData, hydra: OAuth2Client) {
    return {
      clientType: APPLICATION_PROFILES[data.general.type].clientType,
      tokenEndpointAuthMethod: data.oauth.tokenEndpointAuthMethod,
      grantTypes: hydra.grant_types ?? [],
      responseTypes: hydra.response_types ?? [],
      accessTokenStrategy: hydra.access_token_strategy ?? "opaque",
      skipConsent: !!hydra.skip_consent,
      configHash: hashClient(hydra),
      syncStatus: "IN_SYNC" as const,
      syncDetail: null,
      lastSyncedAt: new Date(),
    };
  }

  private credentialMetadata(oauthClientId: string, data: ApplicationData, actor: Actor) {
    const pkj = data.oauth.tokenEndpointAuthMethod === "private_key_jwt";
    return {
      oauthClientId,
      kind: pkj ? ("PRIVATE_KEY_JWT" as const) : ("CLIENT_SECRET" as const),
      jwksUri: pkj && data.oauth.jwksUri ? data.oauth.jwksUri : null,
      keyIds: pkj ? (data.oauth.jwks?.keys ?? []).map((k) => k.kid) : [],
      createdById: actor.id,
      ...(data.oauth.tokenEndpointAuthMethod === "none" ? { status: "REVOKED" as const } : {}),
    };
  }

  private snapshot(data: ApplicationData, hydra: OAuth2Client) {
    return { application: data, hydra: canonicalClient(hydra) };
  }

  private businessSnapshot(app: LoadedApp) {
    return {
      name: app.name,
      description: app.description ?? "",
      owner: app.owner,
      businessDomain: app.businessDomain,
      environment: app.environment,
      identityProviders: app.identityProviders.map((p) => p.providerId).sort(),
      defaultProvider: app.identityProviders.find((p) => p.isDefault)?.providerId ?? null,
      claims: app.claims.map((c) => `${c.claimName}=${c.source}:${c.value}@${c.target}`).sort(),
      tokenPolicyId: app.tokenPolicyId,
      requirePkce: app.requirePkce,
    };
  }

  private businessSnapshotFromData(data: ApplicationData, refs: ResolvedRefs) {
    return {
      name: data.general.name,
      description: data.general.description ?? "",
      owner: data.general.owner,
      businessDomain: data.general.businessDomain,
      environment: data.general.environment,
      identityProviders: [...refs.providerIds].sort(),
      defaultProvider: data.identityProviders.defaultProviderId ?? null,
      claims: data.token.claims.map((c) => `${c.claimName}=${c.source}:${c.value}@${c.target}`).sort(),
      tokenPolicyId: refs.tokenPolicyId,
      requirePkce: data.oauth.requirePkce,
    };
  }

  async endpoints(): Promise<OidcEndpoints> {
    const hydra = await this.ctx.hydra.discovery();
    // Prefer the discovery document served on the issuer URL (the OIDC gateway), which advertises
    // the /connect/* paths and the introspection endpoint. Hydra's own document only has native paths,
    // so it is the fallback when the gateway is not reachable from the API.
    const d = (await this.gatewayDiscovery(hydra.issuer)) ?? hydra;
    return {
      issuer: d.issuer,
      authorizationEndpoint: d.authorization_endpoint,
      tokenEndpoint: d.token_endpoint,
      userinfoEndpoint: d.userinfo_endpoint,
      jwksUri: d.jwks_uri,
      endSessionEndpoint: d.end_session_endpoint,
      revocationEndpoint: d.revocation_endpoint,
      introspectionEndpoint: d.introspection_endpoint,
      // TEMPORARY: Hydra's own generated paths, shown next to the /connect/* ones during the transition.
      // Remove together with the "legacy" block in the portal once clients have moved.
      legacy: {
        authorizationEndpoint: hydra.authorization_endpoint,
        tokenEndpoint: hydra.token_endpoint,
        userinfoEndpoint: hydra.userinfo_endpoint,
        jwksUri: hydra.jwks_uri,
        endSessionEndpoint: hydra.end_session_endpoint,
        revocationEndpoint: hydra.revocation_endpoint,
      },
      introspectionNote: d.introspection_endpoint
        ? "POST application/x-www-form-urlencoded with `token`. The caller authenticates with an active access token as Authorization: Bearer."
        : "Token introspection is an administrative endpoint and is not exposed publicly. Resource servers should validate JWT access tokens against the JWKS or call introspection through a trusted gateway.",
      discoveryUrl: `${d.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
    };
  }

  private gatewayCache: { at: number; issuer: string; value: (HydraDiscovery) | null } | null = null;

  private async gatewayDiscovery(issuer: string): Promise<(HydraDiscovery) | null> {
    const c = this.gatewayCache;
    if (c && c.issuer === issuer && Date.now() - c.at < 60_000) return c.value;
    let value: (HydraDiscovery) | null = null;
    try {
      const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) value = (await res.json()) as HydraDiscovery;
    } catch {
      value = null;
    }
    this.gatewayCache = { at: Date.now(), issuer, value };
    return value;
  }

  private toDetail(app: LoadedApp, live: OAuth2Client | null, endpoints: OidcEndpoints): ApplicationDetail {
    const oc = app.oauthClient;
    const p = app.tokenPolicy;
    let sync: ApplicationDetail["sync"] = { status: "UNKNOWN", detail: null, lastSyncedAt: oc?.lastSyncedAt?.toISOString() ?? null };
    if (oc) {
      if (!live) sync = { ...sync, status: "MISSING_IN_HYDRA", detail: "The OAuth client was not found in Hydra" };
      else if (oc.configHash && hashClient(live) !== oc.configHash) sync = { ...sync, status: "DRIFTED", detail: "Hydra configuration differs from the last configuration written by Thermis" };
      else sync = { ...sync, status: "IN_SYNC" };
    }
    const lifespan = (field: keyof OAuth2Client, fallback: number) => parseGoDuration(live?.[field] as string | undefined) ?? fallback;
    const effective = {
      accessTokenTtl: lifespan("authorization_code_grant_access_token_lifespan", app.accessTokenTtl ?? p?.accessTokenTtl ?? 3600),
      idTokenTtl: lifespan("authorization_code_grant_id_token_lifespan", app.idTokenTtl ?? p?.idTokenTtl ?? 3600),
      refreshTokenTtl: lifespan("authorization_code_grant_refresh_token_lifespan", app.refreshTokenTtl ?? p?.refreshTokenTtl ?? 2592000),
      clientCredentialsTtl: lifespan("client_credentials_grant_access_token_lifespan", p?.clientCredentialsTtl ?? 3600),
    };
    const defaultProvider = app.identityProviders.find((x) => x.isDefault)?.providerId;
    const sortedAudiences = app.audiences.map((a) => a.apiResource);
    return {
      id: app.id,
      version: app.version,
      status: app.status,
      statusReason: app.statusReason,
      general: {
        name: app.name,
        description: app.description ?? "",
        type: app.type,
        owner: app.owner,
        businessDomain: app.businessDomain,
        environment: app.environment,
        logoUrl: app.logoUrl ?? "",
      },
      oauth: {
        clientId: oc?.hydraClientId ?? null,
        clientType: APPLICATION_PROFILES[app.type].clientType,
        tokenEndpointAuthMethod: (live?.token_endpoint_auth_method ?? oc?.tokenEndpointAuthMethod ?? APPLICATION_PROFILES[app.type].authMethods[0]) as AuthMethod,
        ...(live?.token_endpoint_auth_signing_alg ? { tokenEndpointAuthSigningAlg: live.token_endpoint_auth_signing_alg } : {}),
        jwksUri: live?.jwks_uri ?? "",
        ...(live?.jwks?.keys?.length ? { jwks: { keys: live.jwks.keys as unknown as Record<string, unknown>[] } } : {}),
        grantTypes: (live?.grant_types ?? oc?.grantTypes ?? []) as GrantType[],
        responseTypes: live?.response_types ?? oc?.responseTypes ?? [],
        redirectUris: live?.redirect_uris ?? oc?.redirectUris.map((r) => r.uri) ?? [],
        postLogoutRedirectUris: live?.post_logout_redirect_uris ?? oc?.postLogoutRedirectUris.map((r) => r.uri) ?? [],
        allowedCorsOrigins: live?.allowed_cors_origins ?? [],
        scopes: live?.scope ? live.scope.split(" ").filter(Boolean) : app.scopes.map((s) => s.scope.name),
        audiences: sortedAudiences.map((r) => r.id),
        audienceValues: live?.audience ?? sortedAudiences.map((r) => r.audience),
        requireConsent: live ? !live.skip_consent : !(oc?.skipConsent ?? false),
        requirePkce: app.requirePkce,
      },
      identityProviders: {
        providerIds: app.identityProviders.map((x) => x.providerId),
        ...(defaultProvider ? { defaultProviderId: defaultProvider } : {}),
        providers: app.identityProviders.map((x) => ({ id: x.provider.id, name: x.provider.name, type: x.provider.type })),
      },
      token: {
        ...(app.tokenPolicyId ? { tokenPolicyId: app.tokenPolicyId } : {}),
        ...(p ? { tokenPolicyName: p.name } : {}),
        ...(app.accessTokenTtl != null ? { accessTokenTtl: app.accessTokenTtl } : {}),
        ...(app.idTokenTtl != null ? { idTokenTtl: app.idTokenTtl } : {}),
        ...(app.refreshTokenTtl != null ? { refreshTokenTtl: app.refreshTokenTtl } : {}),
        ...(app.issueRefreshToken != null ? { issueRefreshToken: app.issueRefreshToken } : {}),
        accessTokenStrategy: ((live?.access_token_strategy ?? oc?.accessTokenStrategy ?? "opaque") as "opaque" | "jwt"),
        effective,
        claims: app.claims.map((c) => ({ claimName: c.claimName, source: c.source, value: c.value, target: c.target })),
      },
      permissions: app.permissions.map((x) => ({ id: x.permission.id, name: x.permission.name, apiResourceName: x.permission.apiResource.name })),
      credentials: (oc?.credentials ?? []).map((c) => ({
        id: c.id,
        kind: c.kind,
        status: c.status,
        jwksUri: c.jwksUri,
        keyIds: c.keyIds,
        createdAt: c.createdAt.toISOString(),
        supersededAt: c.supersededAt?.toISOString() ?? null,
      })),
      sync,
      endpoints,
      createdAt: app.createdAt.toISOString(),
      updatedAt: app.updatedAt.toISOString(),
      disabledAt: app.disabledAt?.toISOString() ?? null,
    };
  }

  /** Exposed for the reconciliation job. */
  static drift(expected: OAuth2Client, actual: OAuth2Client) {
    return describeDrift(expected, actual);
  }
}

function summarize(changes: { path: string }[]): string {
  if (changes.length === 0) return "No effective changes";
  const roots = [...new Set(changes.map((c) => c.path.split(".").slice(0, 2).join(".")))];
  return `Updated ${roots.slice(0, 6).join(", ")}${roots.length > 6 ? ` and ${roots.length - 6} more` : ""}`;
}
