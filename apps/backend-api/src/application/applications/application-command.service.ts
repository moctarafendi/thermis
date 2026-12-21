// Write use cases for applications (≈ command handlers in .NET).
// Each public method is one use case; the rules it enforces live in src/domain/applications.
import type { ApplicationData, ApplicationDetail, IssuedCredentials, RotatedSecretDto } from "@thermis/shared";
import type { Actor } from "../../context.js";
import type { ResolvedReferences } from "../../domain/applications/application.js";
import {
  assertCanDisable,
  assertCanEnable,
  assertCanRotateSecret,
  assertCanUpdate,
  credentialFor,
  needsNewKeyCredential,
  newClientSecret,
  resolveReferences,
} from "../../domain/applications/application.rules.js";
import {
  businessSnapshot,
  businessSnapshotFromData,
  changesAuthenticationConfig,
  summarizeChanges,
} from "../../domain/applications/application.snapshot.js";
import { buildHydraClient, buildLifespans, canonicalClient } from "../../hydra/client-mapper.js";
import type { OAuth2Client } from "../../hydra/hydra-admin.js";
import { AppError } from "../../lib/errors.js";
import { assertValidSamlSettings, withManagedSamlClient, type SamlBridgeSettings } from "../../domain/applications/saml.js";
import { diff } from "../../security/redact.js";
import type { ApplicationQueryService } from "./application-query.service.js";
import type { ApplicationProvisioner } from "./application-provisioner.js";
import { toApplicationColumns, toClientUris, toHistorySnapshot, toOAuthClientMirror } from "./application.mapper.js";
import { noTokenCacheInvalidation, type TokenCacheInvalidation } from "../common/ports.js";
import type { ApplicationRepository, AuditTrail, ErrorLogger, OAuthClientRegistry } from "./ports.js";

export class ApplicationCommandService {
  constructor(
    private readonly repository: ApplicationRepository,
    private readonly clients: OAuthClientRegistry,
    private readonly auditTrail: AuditTrail,
    private readonly provisioner: ApplicationProvisioner,
    private readonly queries: ApplicationQueryService,
    private readonly logger: ErrorLogger,
    private readonly samlBridge: SamlBridgeSettings | null = null,
    private readonly tokenCache: TokenCacheInvalidation = noTokenCacheInvalidation,
    private readonly adminPortalClientId: string = "",
  ) {}

  /** Registers an application and its Hydra client. The secret is returned only here. */
  async create(input: ApplicationData, actor: Actor): Promise<IssuedCredentials> {
    const { data, refs } = await this.prepare(input, undefined, false);
    const app = await this.repository.inTransaction(async (uow) => {
      const created = await uow.createApplication({
        ...toApplicationColumns(data, refs),
        status: "PROVISIONING",
        createdById: actor.type === "ADMIN" ? actor.id : null,
      });
      await uow.replaceAssignments(created.id, data, refs);
      return created;
    });
    const { clientId, clientSecret } = await this.provisioner.provision(app.id, data, refs, actor, "Application registered");
    const [detail, endpoints] = await Promise.all([this.queries.get(app.id), this.queries.endpoints()]);
    return { application: detail, clientId, clientSecret, endpoints };
  }

  /**
   * Update saga: Hydra is updated first (it is the protocol source of truth); if the
   * subsequent DB transaction fails, the previous Hydra configuration is restored.
   * A FAILED registration (no Hydra client yet) re-runs provisioning instead.
   */
  async update(id: string, input: ApplicationData, expectedVersion: number, actor: Actor): Promise<ApplicationDetail | IssuedCredentials> {
    const app = await this.queries.load(id);
    if (app.type !== input.general.type) assertCanUpdate(app, input, expectedVersion); // the type check comes first
    const isAdminPortal = app.oauthClient?.hydraClientId === this.adminPortalClientId;
    const { data, refs } = await this.prepare(input, id, isAdminPortal);
    assertCanUpdate(app, data, expectedVersion);

    if (!app.oauthClient) {
      await this.repository.inTransaction(async (uow) => {
        const updated = await uow.updateApplicationIfVersion(id, expectedVersion, {
          ...toApplicationColumns(data, refs),
          status: "PROVISIONING",
        });
        if (!updated) throw AppError.versionConflict();
        await uow.replaceAssignments(id, data, refs);
      });
      const { clientId, clientSecret } = await this.provisioner.provision(id, data, refs, actor, "Provisioning retried");
      return { application: await this.queries.get(id), clientId, clientSecret, endpoints: await this.queries.endpoints() };
    }

    const oc = app.oauthClient;
    const clientId = oc.hydraClientId;
    const before = await this.clients.getClient(clientId);
    if (!before) throw AppError.conflict("The OAuth client no longer exists in Hydra. Run reconciliation before editing.");
    const failure = { action: "application.updated", targetType: "application", targetId: id, targetName: app.name };

    // 1. Hydra
    const desired = buildHydraClient({ applicationId: id, data, audienceValues: refs.audienceValues, token: refs.token });
    let after: OAuth2Client;
    try {
      await this.clients.replaceClient(clientId, { ...desired, client_id: clientId });
      after = await this.clients.setLifespans(clientId, buildLifespans(refs.token));
    } catch (err) {
      await this.restoreHydra(clientId, before);
      await this.auditTrail.recordFailure(actor, failure, err);
      throw err;
    }

    // 2. Database (Hydra is rolled back if this fails)
    const changes = [
      ...diff(businessSnapshot(app), businessSnapshotFromData(data, refs)),
      ...diff(canonicalClient(before), canonicalClient(after)).map((c) => ({ ...c, path: `hydra.${c.path}` })),
    ];
    try {
      await this.repository.inTransaction(async (uow) => {
        const updated = await uow.updateApplicationIfVersion(id, expectedVersion, toApplicationColumns(data, refs));
        if (!updated) throw AppError.versionConflict();
        await uow.replaceAssignments(id, data, refs);
        await uow.updateOAuthClient(oc.id, toOAuthClientMirror(data, after), toClientUris(data));
        if (needsNewKeyCredential(oc, data)) {
          await uow.supersedeActiveCredentials(oc.id);
          await uow.addCredential(oc.id, credentialFor(data), actor.id);
        }
        await uow.recordHistory(actor, id, toHistorySnapshot(data, after), summarizeChanges(changes));
        await uow.audit(actor, {
          action: "application.updated",
          targetType: "application",
          targetId: id,
          targetName: data.general.name,
          details: { changes },
        });
        if (changesAuthenticationConfig(changes)) {
          await uow.audit(actor, {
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
      if (!(err instanceof AppError && err.code === "VERSION_CONFLICT")) await this.auditTrail.recordFailure(actor, failure, err);
      throw err;
    }
    return this.queries.get(id);
  }

  async delete(id: string, actor: Actor): Promise<void> {
    const app = await this.queries.load(id);
    const clientId = app.oauthClient?.hydraClientId ?? null;
    if (clientId) {
      await this.clients.deleteClient(clientId);
      await this.tokenCache.revokeClient(clientId);
    }
    await this.repository.inTransaction(async (uow) => {
      await uow.recordHistory(actor, id, { deleted: true, name: app.name, clientId }, "Application deleted");
      await uow.deleteApplication(id);
      await uow.audit(actor, {
        action: "application.deleted",
        targetType: "application",
        targetId: id,
        targetName: app.name,
        details: { clientId },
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
    const app = await this.queries.load(id);
    assertCanDisable(app);
    await this.repository.inTransaction(async (uow) => {
      await uow.setStatus(id, { status: "DISABLED", statusReason: reason || null, disabledAt: new Date() }, { incrementVersion: true });
      await uow.audit(actor, {
        action: "application.disabled",
        targetType: "application",
        targetId: id,
        targetName: app.name,
        details: { reason },
      });
    });
    const warnings: string[] = [];
    if (app.oauthClient) {
      const clientId = app.oauthClient.hydraClientId;
      await this.clients.deleteClientTokens(clientId).catch((e: Error) => warnings.push(`Access tokens were not revoked: ${e.message}`));
      await this.clients
        .revokeConsentSessions({ client: clientId, all: true })
        .catch((e: Error) => warnings.push(`Consent sessions were not revoked: ${e.message}`));
      if (!(await this.tokenCache.revokeClient(clientId)))
        warnings.push("The gateway's token cache was not told: cached token answers may stay valid until its cache TTL");
    }
    return { warnings };
  }

  async enable(id: string, actor: Actor): Promise<void> {
    const app = await this.queries.load(id);
    assertCanEnable(app);
    await this.repository.inTransaction(async (uow) => {
      await uow.setStatus(id, { status: "ACTIVE", statusReason: null, disabledAt: null }, { incrementVersion: true });
      await uow.audit(actor, { action: "application.enabled", targetType: "application", targetId: id, targetName: app.name });
    });
  }

  /**
   * Hydra stores a single (hashed) secret per client, so rotation is an immediate
   * replacement: the previous secret stops working as soon as this call returns.
   * The new secret is returned once and never persisted by Thermis.
   */
  async rotateSecret(id: string, actor: Actor): Promise<RotatedSecretDto> {
    const app = await this.queries.load(id);
    const oc = assertCanRotateSecret(app);
    const clientSecret = newClientSecret();
    try {
      await this.clients.patchClient(oc.hydraClientId, [{ op: "replace", path: "/client_secret", value: clientSecret }]);
    } catch (err) {
      await this.auditTrail.recordFailure(
        actor,
        { action: "client_secret.rotated", targetType: "application", targetId: id, targetName: app.name },
        err,
      );
      throw err;
    }
    await this.repository.inTransaction(async (uow) => {
      await uow.supersedeActiveCredentials(oc.id);
      await uow.addCredential(oc.id, { kind: "CLIENT_SECRET" }, actor.id);
      await uow.audit(actor, {
        action: "client_secret.rotated",
        targetType: "application",
        targetId: id,
        targetName: app.name,
        details: { clientId: oc.hydraClientId },
      });
    });
    return { clientId: oc.hydraClientId, clientSecret };
  }

  /** Replaces the API permissions granted to the application (added to its tokens by the token hook). */
  async setPermissions(id: string, permissionIds: string[], actor: Actor): Promise<ApplicationDetail> {
    const app = await this.queries.load(id);
    const found = await this.repository.findPermissions(permissionIds);
    if (found.length !== new Set(permissionIds).size) throw AppError.validation([{ path: "permissionIds", message: "Unknown permission" }]);
    await this.repository.inTransaction(async (uow) => {
      await uow.replacePermissions(
        id,
        found.map((p) => p.id),
      );
      await uow.audit(actor, {
        action: "application.permissions_updated",
        targetType: "application",
        targetId: id,
        targetName: app.name,
        details: { permissions: found.map((p) => p.name) },
      });
    });
    return this.queries.get(id);
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  private async resolve(data: ApplicationData, isAdminPortal: boolean): Promise<ResolvedReferences> {
    return resolveReferences(data, await this.repository.findCatalogReferences(data), { isAdminPortal });
  }

  /**
   * Input as it will be stored and sent to Hydra, with its validated references. SAML applications
   * get the OAuth client Thermis manages for them, and their SP metadata is checked; an entityID may
   * belong to one application only.
   */
  private async prepare(
    input: ApplicationData,
    applicationId: string | undefined,
    isAdminPortal: boolean,
  ): Promise<{ data: ApplicationData; refs: ResolvedReferences }> {
    if (input.general.type !== "SAML") return { data: input, refs: await this.resolve(input, isAdminPortal) };
    if (!this.samlBridge) {
      throw AppError.conflict("The SAML bridge is not configured in the API (SAML_BRIDGE_PUBLIC_URL, SAML_BRIDGE_JWKS_URI)");
    }
    const metadata = assertValidSamlSettings(input);
    const owner = await this.repository.findSamlEntityOwner(metadata.entityId);
    if (owner && owner.applicationId !== applicationId) {
      throw AppError.validation([
        { path: "saml.metadataXml", message: `entityID ${metadata.entityId} is already registered by '${owner.name}'` },
      ]);
    }
    const data = withManagedSamlClient(input, this.samlBridge);
    const refs = await this.resolve(data, isAdminPortal);
    return { data, refs: { ...refs, saml: { entityId: metadata.entityId, acsUrl: metadata.acsUrl } } };
  }

  /** Puts the previous client configuration back into Hydra. Failures are logged; reconciliation reports the drift. */
  private async restoreHydra(clientId: string, before: OAuth2Client): Promise<void> {
    try {
      const { client_secret: _s, created_at: _c, updated_at: _u, registration_access_token: _r, ...rest } = before;
      await this.clients.replaceClient(clientId, rest);
      await this.clients.setLifespans(clientId, {
        authorization_code_grant_access_token_lifespan: before.authorization_code_grant_access_token_lifespan,
        authorization_code_grant_id_token_lifespan: before.authorization_code_grant_id_token_lifespan,
        authorization_code_grant_refresh_token_lifespan: before.authorization_code_grant_refresh_token_lifespan,
        refresh_token_grant_access_token_lifespan: before.refresh_token_grant_access_token_lifespan,
        refresh_token_grant_id_token_lifespan: before.refresh_token_grant_id_token_lifespan,
        refresh_token_grant_refresh_token_lifespan: before.refresh_token_grant_refresh_token_lifespan,
        client_credentials_grant_access_token_lifespan: before.client_credentials_grant_access_token_lifespan,
      });
    } catch (err) {
      this.logger.error({ err, clientId }, "failed to restore previous Hydra client configuration; reconciliation will report drift");
    }
  }
}
