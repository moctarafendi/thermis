// Registration saga: creates the Hydra client for an application row that already exists.
import type { ApplicationData } from "@thermis/shared";
import type { Actor } from "../../context.js";
import type { ResolvedReferences } from "../../domain/applications/application.js";
import { credentialFor, usesClientSecret } from "../../domain/applications/application.rules.js";
import { buildHydraClient, buildLifespans } from "../../hydra/client-mapper.js";
import type { OAuth2Client } from "../../hydra/hydra-admin.js";
import { toClientUris, toHistorySnapshot, toOAuthClientMirror } from "./application.mapper.js";
import type { ApplicationRepository, AuditTrail, ErrorLogger, OAuthClientRegistry } from "./ports.js";

export class ApplicationProvisioner {
  constructor(
    private readonly repository: ApplicationRepository,
    private readonly clients: OAuthClientRegistry,
    private readonly auditTrail: AuditTrail,
    private readonly logger: ErrorLogger,
  ) {}

  /**
   * Steps (the application row is already stored with status PROVISIONING):
   *   1. Hydra: create client, then set per-client token lifespans
   *   2. DB: OAuthClient mirror + credential metadata, status ACTIVE (one transaction)
   * Any failure after the Hydra client exists deletes it again (compensation) and marks the
   * application FAILED so it can be fixed and re-saved, or deleted.
   *
   * @returns the client secret only for secret-based clients; it is never stored by Thermis.
   */
  async provision(
    applicationId: string,
    data: ApplicationData,
    refs: ResolvedReferences,
    actor: Actor,
    summary: string,
  ): Promise<{ clientId: string; clientSecret: string | null }> {
    const failure = { action: "application.created", targetType: "application", targetId: applicationId, targetName: data.general.name };
    const desired = buildHydraClient({ applicationId, data, audienceValues: refs.audienceValues, token: refs.token });

    let created: OAuth2Client;
    try {
      created = await this.clients.createClient(desired);
    } catch (err) {
      await this.markFailed(applicationId, err);
      await this.auditTrail.recordFailure(actor, failure, err);
      throw err;
    }

    const clientId = created.client_id!;
    const clientSecret = usesClientSecret(data.oauth.tokenEndpointAuthMethod) ? (created.client_secret ?? null) : null;
    try {
      const final = await this.clients.setLifespans(clientId, buildLifespans(refs.token));
      await this.repository.inTransaction(async (uow) => {
        const oc = await uow.createOAuthClient(applicationId, clientId, toOAuthClientMirror(data, final), toClientUris(data));
        await uow.addCredential(oc.id, credentialFor(data), actor.id);
        await uow.setStatus(applicationId, { status: "ACTIVE", statusReason: null });
        await uow.recordHistory(actor, applicationId, toHistorySnapshot(data, final), summary);
        await uow.audit(actor, {
          action: "application.created",
          targetType: "application",
          targetId: applicationId,
          targetName: data.general.name,
          details: { clientId, type: data.general.type, environment: data.general.environment, grantTypes: final.grant_types },
        });
      });
    } catch (err) {
      await this.clients
        .deleteClient(clientId)
        .catch((e) =>
          this.logger.error({ err: e, clientId }, "compensation failed: Hydra client left orphaned; reconciliation will report it"),
        );
      await this.markFailed(applicationId, err);
      await this.auditTrail.recordFailure(actor, failure, err);
      throw err;
    }
    return { clientId, clientSecret };
  }

  /** Best effort: a failure here is logged, the original error is what matters. */
  private async markFailed(applicationId: string, err: unknown): Promise<void> {
    const reason = (err as Error)?.message?.slice(0, 500) ?? "Provisioning failed";
    await this.repository
      .markFailed(applicationId, reason)
      .catch((e) => this.logger.error({ err: e, id: applicationId }, "could not mark application as FAILED"));
  }
}
