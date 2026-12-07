import type { ApplicationData } from "@thermis/shared";
import { applicationInputSchema } from "@thermis/shared";
import type { Actor, AppContext } from "../../context.js";
import { canonicalClient, hashClient, THERMIS_METADATA_KEY } from "../../hydra/client-mapper.js";
import { AppError } from "../../lib/errors.js";
import { audit } from "../../infrastructure/persistence/prisma-audit-log.js";
import { createApplicationServices } from "../../composition-root.js";

export interface ReconciliationReport {
  checkedAt: string;
  inSync: number;
  drifted: { applicationId: string; name: string; clientId: string; fields: string[] }[];
  missingInHydra: { applicationId: string; name: string; clientId: string }[];
  orphanedInHydra: { clientId: string; clientName: string; applicationId: string | null }[];
  unmanagedInHydra: { clientId: string; clientName: string }[];
  staleProvisioning: { applicationId: string; name: string }[];
}

/**
 * Detects and repairs inconsistencies between PostgreSQL and Hydra.
 * Detection is safe to run continuously; repairs are explicit administrator actions.
 */
export class ReconciliationService {
  constructor(private readonly ctx: AppContext) {}

  async run(actor: Actor | null): Promise<ReconciliationReport> {
    const [hydraClients, dbClients] = await Promise.all([
      this.ctx.hydra.listAllClients(),
      this.ctx.db.oAuthClient.findMany({ include: { application: { select: { id: true, name: true } } } }),
    ]);
    const byId = new Map(hydraClients.map((c) => [c.client_id!, c]));
    const known = new Set(dbClients.map((c) => c.hydraClientId));
    const report: ReconciliationReport = { checkedAt: new Date().toISOString(), inSync: 0, drifted: [], missingInHydra: [], orphanedInHydra: [], unmanagedInHydra: [], staleProvisioning: [] };

    for (const oc of dbClients) {
      const live = byId.get(oc.hydraClientId);
      if (!live) {
        report.missingInHydra.push({ applicationId: oc.applicationId, name: oc.application.name, clientId: oc.hydraClientId });
        await this.ctx.db.oAuthClient.update({ where: { id: oc.id }, data: { syncStatus: "MISSING_IN_HYDRA", syncDetail: "Client not found in Hydra", lastSyncedAt: new Date() } });
        continue;
      }
      if (oc.configHash && hashClient(live) !== oc.configHash) {
        const fields = await this.driftFields(oc.applicationId, live);
        report.drifted.push({ applicationId: oc.applicationId, name: oc.application.name, clientId: oc.hydraClientId, fields });
        await this.ctx.db.oAuthClient.update({ where: { id: oc.id }, data: { syncStatus: "DRIFTED", syncDetail: `Changed outside Thermis: ${fields.join(", ") || "unknown fields"}`, lastSyncedAt: new Date() } });
      } else {
        report.inSync++;
        await this.ctx.db.oAuthClient.update({ where: { id: oc.id }, data: { syncStatus: "IN_SYNC", syncDetail: null, lastSyncedAt: new Date() } });
      }
    }

    for (const c of hydraClients) {
      if (known.has(c.client_id!)) continue;
      const meta = (c.metadata as Record<string, { applicationId?: string; managed?: boolean }> | undefined)?.[THERMIS_METADATA_KEY];
      if (meta?.managed) report.orphanedInHydra.push({ clientId: c.client_id!, clientName: c.client_name ?? "", applicationId: meta.applicationId ?? null });
      else report.unmanagedInHydra.push({ clientId: c.client_id!, clientName: c.client_name ?? "" });
    }

    const stale = await this.ctx.db.application.findMany({ where: { status: "PROVISIONING", updatedAt: { lt: new Date(Date.now() - 10 * 60_000) } }, select: { id: true, name: true } });
    for (const a of stale) {
      report.staleProvisioning.push({ applicationId: a.id, name: a.name });
      await this.ctx.db.application.update({ where: { id: a.id }, data: { status: "FAILED", statusReason: "Provisioning did not complete; re-save to retry" } });
    }

    if (actor) {
      await audit(this.ctx.db, actor, {
        action: "reconciliation.run",
        targetType: "system",
        details: { inSync: report.inSync, drifted: report.drifted.length, missing: report.missingInHydra.length, orphaned: report.orphanedInHydra.length, stale: report.staleProvisioning.length },
      });
    }
    return report;
  }

  private async driftFields(applicationId: string, live: Parameters<typeof canonicalClient>[0]): Promise<string[]> {
    const last = await this.ctx.db.configurationHistory.findFirst({ where: { entityType: "APPLICATION", entityId: applicationId }, orderBy: { version: "desc" } });
    const expected = (last?.snapshot as { hydra?: Record<string, unknown> } | null)?.hydra;
    if (!expected) return [];
    const actual = canonicalClient(live);
    return Object.keys(expected).filter((k) => JSON.stringify(expected[k]) !== JSON.stringify(actual[k]));
  }

  /** Re-applies the last configuration Thermis wrote (from configuration history). */
  async restore(applicationId: string, actor: Actor) {
    const app = await this.ctx.db.application.findUnique({ where: { id: applicationId }, include: { oauthClient: true } });
    if (!app?.oauthClient) throw AppError.notFound("Application");
    const rows = await this.ctx.db.configurationHistory.findMany({
      where: { entityType: "APPLICATION", entityId: applicationId },
      orderBy: { version: "desc" },
      take: 20,
    });
    let last: (typeof rows)[number] | undefined;
    let data: ApplicationData | undefined;
    for (const row of rows) {
      const parsed = applicationInputSchema.safeParse((row.snapshot as { application?: unknown } | null)?.application);
      if (parsed.success) {
        last = row;
        data = parsed.data;
        break;
      }
    }
    if (!data || !last) throw AppError.conflict("No restorable configuration found in history");
    const { commands } = createApplicationServices(this.ctx);
    const live = await this.ctx.hydra.getClient(app.oauthClient.hydraClientId);
    if (!live) {
      // Recreating a client would issue a new client_id; that is a registration, not a repair.
      throw AppError.conflict("The client is missing in Hydra. Delete and re-register the application, or restore Hydra from backup.");
    }
    await audit(this.ctx.db, actor, { action: "reconciliation.restore", targetType: "application", targetId: applicationId, targetName: app.name, details: { fromVersion: last.version } });
    return commands.update(applicationId, data, app.version, actor);
  }

  async deleteOrphan(clientId: string, actor: Actor) {
    if (await this.ctx.db.oAuthClient.count({ where: { hydraClientId: clientId } })) throw AppError.conflict("Client is not orphaned");
    const live = await this.ctx.hydra.getClient(clientId);
    const meta = (live?.metadata as Record<string, { managed?: boolean }> | undefined)?.[THERMIS_METADATA_KEY];
    if (!live) throw AppError.notFound("OAuth client");
    if (!meta?.managed) throw AppError.conflict("Only clients created by Thermis can be removed here");
    await this.ctx.hydra.deleteClient(clientId);
    await audit(this.ctx.db, actor, { action: "reconciliation.orphan_deleted", targetType: "oauth_client", targetId: clientId, targetName: live.client_name ?? null });
  }
}
