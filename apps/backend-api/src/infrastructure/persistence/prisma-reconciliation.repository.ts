// Prisma implementation of the reconciliation repository.
import type { ReconciliationRepository, StoredClient, SyncStatus } from "../../application/reconciliation/ports.js";
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { Db } from "../../lib/prisma.js";
import { audit } from "./prisma-audit-log.js";

export class PrismaReconciliationRepository implements ReconciliationRepository {
  constructor(private readonly db: Db) {}

  async listClients(): Promise<StoredClient[]> {
    const rows = await this.db.oAuthClient.findMany({ include: { application: { select: { id: true, name: true } } } });
    return rows.map((c) => ({
      id: c.id,
      hydraClientId: c.hydraClientId,
      applicationId: c.applicationId,
      applicationName: c.application.name,
      configHash: c.configHash,
    }));
  }

  async isKnownClient(hydraClientId: string): Promise<boolean> {
    return (await this.db.oAuthClient.count({ where: { hydraClientId } })) > 0;
  }

  async markSync(oauthClientId: string, status: SyncStatus, detail: string | null): Promise<void> {
    await this.db.oAuthClient.update({
      where: { id: oauthClientId },
      data: { syncStatus: status, syncDetail: detail, lastSyncedAt: new Date() },
    });
  }

  findStaleProvisioning(before: Date) {
    return this.db.application.findMany({ where: { status: "PROVISIONING", updatedAt: { lt: before } }, select: { id: true, name: true } });
  }

  async markFailed(applicationId: string, reason: string): Promise<void> {
    await this.db.application.update({ where: { id: applicationId }, data: { status: "FAILED", statusReason: reason } });
  }

  async lastWrittenClient(applicationId: string): Promise<Record<string, unknown> | undefined> {
    const last = await this.db.configurationHistory.findFirst({
      where: { entityType: "APPLICATION", entityId: applicationId },
      orderBy: { version: "desc" },
    });
    return (last?.snapshot as { hydra?: Record<string, unknown> } | null)?.hydra;
  }

  recentSnapshots(applicationId: string, take: number) {
    return this.db.configurationHistory.findMany({
      where: { entityType: "APPLICATION", entityId: applicationId },
      orderBy: { version: "desc" },
      take,
      select: { version: true, snapshot: true },
    });
  }

  async findApplication(applicationId: string) {
    const app = await this.db.application.findUnique({
      where: { id: applicationId },
      include: { oauthClient: { select: { hydraClientId: true } } },
    });
    if (!app?.oauthClient) return null;
    return { id: app.id, name: app.name, version: app.version, hydraClientId: app.oauthClient.hydraClientId };
  }

  audit(actor: Actor, entry: AuditEntry): Promise<void> {
    return audit(this.db, actor, entry);
  }
}
