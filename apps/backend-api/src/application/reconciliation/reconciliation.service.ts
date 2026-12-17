// Detects and repairs inconsistencies between PostgreSQL and Hydra.
// Detection is safe to run continuously (the API schedules it); repairs are explicit administrator actions.
import { applicationInputSchema, type ApplicationData } from "@thermis/shared";
import type { Actor } from "../../context.js";
import {
  assertCanDeleteOrphan,
  clientMissingError,
  driftDetail,
  driftedFields,
  emptyReport,
  MISSING_IN_HYDRA_DETAIL,
  nothingToRestoreError,
  STALE_PROVISIONING_MS,
  STALE_PROVISIONING_REASON,
  type ManagedClientMetadata,
  type ReconciliationReport,
} from "../../domain/reconciliation/reconciliation.js";
import { canonicalClient, hashClient, THERMIS_METADATA_KEY } from "../../hydra/client-mapper.js";
import type { OAuth2Client } from "../../hydra/hydra-admin.js";
import { AppError } from "../../lib/errors.js";
import type { ApplicationUpdater, HydraClientDirectory, ReconciliationRepository } from "./ports.js";

/** How many history versions `restore` looks through for one it can re-apply. */
const RESTORE_LOOKBACK = 20;

const managedMetadataOf = (c: OAuth2Client) => (c.metadata as Record<string, ManagedClientMetadata> | undefined)?.[THERMIS_METADATA_KEY];

export class ReconciliationService {
  constructor(
    private readonly repository: ReconciliationRepository,
    private readonly hydra: HydraClientDirectory,
    private readonly applications: ApplicationUpdater,
  ) {}

  /** `actor` null = scheduled run: no audit entry. */
  async run(actor: Actor | null): Promise<ReconciliationReport> {
    const [hydraClients, stored] = await Promise.all([this.hydra.listAllClients(), this.repository.listClients()]);
    const byId = new Map(hydraClients.map((c) => [c.client_id!, c]));
    const known = new Set(stored.map((c) => c.hydraClientId));
    const report = emptyReport(new Date());

    for (const oc of stored) {
      const live = byId.get(oc.hydraClientId);
      if (!live) {
        report.missingInHydra.push({ applicationId: oc.applicationId, name: oc.applicationName, clientId: oc.hydraClientId });
        await this.repository.markSync(oc.id, "MISSING_IN_HYDRA", MISSING_IN_HYDRA_DETAIL);
        continue;
      }
      if (oc.configHash && hashClient(live) !== oc.configHash) {
        const fields = driftedFields(await this.repository.lastWrittenClient(oc.applicationId), canonicalClient(live));
        report.drifted.push({ applicationId: oc.applicationId, name: oc.applicationName, clientId: oc.hydraClientId, fields });
        await this.repository.markSync(oc.id, "DRIFTED", driftDetail(fields));
      } else {
        report.inSync++;
        await this.repository.markSync(oc.id, "IN_SYNC", null);
      }
    }

    for (const c of hydraClients) {
      if (known.has(c.client_id!)) continue;
      const meta = managedMetadataOf(c);
      if (meta?.managed)
        report.orphanedInHydra.push({ clientId: c.client_id!, clientName: c.client_name ?? "", applicationId: meta.applicationId ?? null });
      else report.unmanagedInHydra.push({ clientId: c.client_id!, clientName: c.client_name ?? "" });
    }

    for (const a of await this.repository.findStaleProvisioning(new Date(Date.now() - STALE_PROVISIONING_MS))) {
      report.staleProvisioning.push({ applicationId: a.id, name: a.name });
      await this.repository.markFailed(a.id, STALE_PROVISIONING_REASON);
    }

    if (actor) {
      await this.repository.audit(actor, {
        action: "reconciliation.run",
        targetType: "system",
        details: {
          inSync: report.inSync,
          drifted: report.drifted.length,
          missing: report.missingInHydra.length,
          orphaned: report.orphanedInHydra.length,
          stale: report.staleProvisioning.length,
        },
      });
    }
    return report;
  }

  /** Re-applies the last configuration Thermis wrote (from configuration history). */
  async restore(applicationId: string, actor: Actor): Promise<unknown> {
    const app = await this.repository.findApplication(applicationId);
    if (!app) throw AppError.notFound("Application");
    const restorable = await this.lastRestorable(applicationId);
    if (!restorable) throw nothingToRestoreError();
    if (!(await this.hydra.getClient(app.hydraClientId))) throw clientMissingError();
    await this.repository.audit(actor, {
      action: "reconciliation.restore",
      targetType: "application",
      targetId: applicationId,
      targetName: app.name,
      details: { fromVersion: restorable.version },
    });
    return this.applications.update(applicationId, restorable.data, app.version, actor);
  }

  async deleteOrphan(clientId: string, actor: Actor): Promise<void> {
    const known = await this.repository.isKnownClient(clientId);
    const live = known ? null : await this.hydra.getClient(clientId);
    assertCanDeleteOrphan(known, !!live, live ? managedMetadataOf(live) : undefined);
    await this.hydra.deleteClient(clientId);
    await this.repository.audit(actor, {
      action: "reconciliation.orphan_deleted",
      targetType: "oauth_client",
      targetId: clientId,
      targetName: live!.client_name ?? null,
    });
  }

  /** Newest history version whose `application` part is still a valid input (older formats are skipped). */
  private async lastRestorable(applicationId: string): Promise<{ version: number; data: ApplicationData } | null> {
    for (const row of await this.repository.recentSnapshots(applicationId, RESTORE_LOOKBACK)) {
      const parsed = applicationInputSchema.safeParse((row.snapshot as { application?: unknown } | null)?.application);
      if (parsed.success) return { version: row.version, data: parsed.data };
    }
    return null;
  }
}
