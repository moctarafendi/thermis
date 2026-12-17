// Reconciliation between PostgreSQL and Hydra against the real stack. Characterization tests:
// written against the code before the layered refactor, so the refactor must keep the report,
// the sync status written back, the repairs and their audit entries.
// (Drift detection + restore of a changed client is covered in applications.test.ts.)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReconciliationService } from "../../src/composition-root.js";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const suffix = Date.now().toString(36);

describe.skipIf(!integrationEnabled)("reconciliation", () => {
  let h: Harness;
  let admin: Awaited<ReturnType<Harness["sessionFor"]>>;
  let auditor: Awaited<ReturnType<Harness["sessionFor"]>>;
  const apps: string[] = [];
  const hydraClients: string[] = [];

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    auditor = await h.sessionFor("AUDITOR", "it-auditor@thermis.test");
  });

  afterAll(async () => {
    for (const id of apps) await admin.del(`/api/applications/${id}`);
    for (const id of hydraClients) await h.ctx.hydra.deleteClient(id).catch(() => undefined);
    await h?.close();
  });

  const m2m = (name: string) => ({
    general: { name, type: "M2M", owner: "QA", businessDomain: "Ops", environment: "DEVELOPMENT" },
    oauth: { tokenEndpointAuthMethod: "client_secret_post", grantTypes: ["client_credentials"], scopes: ["customer.read"] },
  });
  const register = async (name: string) => {
    const reg = await admin.post("/api/applications", m2m(name));
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    apps.push(reg.body.application.id);
    return { id: reg.body.application.id as string, clientId: reg.body.clientId as string };
  };
  const syncOf = (applicationId: string) => h.ctx.db.oAuthClient.findUniqueOrThrow({ where: { applicationId } });

  let inSync: { id: string; clientId: string };
  let missing: { id: string; clientId: string };
  let stale: { id: string; clientId: string };
  let orphanId: string;
  let unmanagedId: string;

  it("classifies every client and writes the sync status back", async () => {
    inSync = await register(`IT Recon Ok ${suffix}`);
    missing = await register(`IT Recon Missing ${suffix}`);
    stale = await register(`IT Recon Stale ${suffix}`);
    await h.ctx.hydra.deleteClient(missing.clientId);
    // an explicit updatedAt overrides @updatedAt; time computed in JS (the column is UTC, the DB session is not)
    await h.ctx.db.application.update({
      where: { id: stale.id },
      data: { status: "PROVISIONING", updatedAt: new Date(Date.now() - 11 * 60_000) },
    });
    const orphan = await h.ctx.hydra.createClient({
      client_name: `IT Orphan ${suffix}`,
      metadata: { thermis: { managed: true, applicationId: "00000000-0000-4000-8000-000000000000" } },
    });
    orphanId = orphan.client_id!;
    hydraClients.push(orphanId);
    const unmanaged = await h.ctx.hydra.createClient({ client_name: `IT Unmanaged ${suffix}` });
    unmanagedId = unmanaged.client_id!;
    hydraClients.push(unmanagedId);

    const res = await admin.post("/api/reconciliation/run");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const report = res.body;
    expect(Object.keys(report).sort()).toEqual([
      "checkedAt",
      "drifted",
      "inSync",
      "missingInHydra",
      "orphanedInHydra",
      "staleProvisioning",
      "unmanagedInHydra",
    ]);
    expect(Date.parse(report.checkedAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(report.inSync).toBeGreaterThanOrEqual(2);

    expect(report.missingInHydra).toContainEqual({
      applicationId: missing.id,
      name: `IT Recon Missing ${suffix}`,
      clientId: missing.clientId,
    });
    expect(report.orphanedInHydra).toContainEqual({
      clientId: orphanId,
      clientName: `IT Orphan ${suffix}`,
      applicationId: "00000000-0000-4000-8000-000000000000",
    });
    expect(report.unmanagedInHydra).toContainEqual({ clientId: unmanagedId, clientName: `IT Unmanaged ${suffix}` });
    expect(report.staleProvisioning).toContainEqual({ applicationId: stale.id, name: `IT Recon Stale ${suffix}` });
    for (const list of [report.drifted, report.missingInHydra, report.staleProvisioning]) {
      expect(list.map((x: { applicationId: string }) => x.applicationId)).not.toContain(inSync.id);
    }

    expect(await syncOf(inSync.id)).toMatchObject({ syncStatus: "IN_SYNC", syncDetail: null, lastSyncedAt: expect.any(Date) });
    expect(await syncOf(missing.id)).toMatchObject({ syncStatus: "MISSING_IN_HYDRA", syncDetail: "Client not found in Hydra" });
    expect(await h.ctx.db.application.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({
      status: "FAILED",
      statusReason: "Provisioning did not complete; re-save to retry",
    });

    const entry = await h.ctx.db.auditLog.findFirstOrThrow({
      where: { action: "reconciliation.run", actorEmail: "it-super@thermis.test" },
      orderBy: { createdAt: "desc" },
    });
    expect(entry.targetType).toBe("system");
    expect(entry.details).toEqual({
      inSync: report.inSync,
      drifted: report.drifted.length,
      missing: report.missingInHydra.length,
      orphaned: report.orphanedInHydra.length,
      stale: report.staleProvisioning.length,
    });
  });

  it("runs without an actor (scheduler) and then writes no audit entry", async () => {
    const before = await h.ctx.db.auditLog.count({ where: { action: "reconciliation.run" } });
    const report = await createReconciliationService(h.ctx).run(null);
    expect(report.missingInHydra.map((x) => x.applicationId)).toContain(missing.id);
    // the API's own scheduler (yarn dev:api) also runs with a null actor, so only check we added none
    expect(await h.ctx.db.auditLog.count({ where: { action: "reconciliation.run" } })).toBe(before);
  });

  it("deletes only orphaned clients that Thermis created", async () => {
    const known = await admin.del(`/api/reconciliation/orphans/${inSync.clientId}`);
    expect(known.status).toBe(409);
    expect(known.body.error.message).toBe("Client is not orphaned");

    const unmanaged = await admin.del(`/api/reconciliation/orphans/${unmanagedId}`);
    expect(unmanaged.status).toBe(409);
    expect(unmanaged.body.error.message).toBe("Only clients created by Thermis can be removed here");

    const unknown = await admin.del(`/api/reconciliation/orphans/it-unknown-${suffix}`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.message).toBe("OAuth client not found");

    const ok = await admin.del(`/api/reconciliation/orphans/${orphanId}`);
    expect(ok.status).toBe(204);
    expect(await h.ctx.hydra.getClient(orphanId)).toBeNull();
    const entry = await h.ctx.db.auditLog.findFirstOrThrow({ where: { action: "reconciliation.orphan_deleted", targetId: orphanId } });
    expect(entry).toMatchObject({ targetType: "oauth_client", targetName: `IT Orphan ${suffix}` });
  });

  it("refuses restores it cannot do safely", async () => {
    const unknown = await admin.post(`/api/reconciliation/applications/00000000-0000-4000-8000-000000000000/restore`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.message).toBe("Application not found");

    const gone = await admin.post(`/api/reconciliation/applications/${missing.id}/restore`);
    expect(gone.status).toBe(409);
    expect(gone.body.error.message).toBe(
      "The client is missing in Hydra. Delete and re-register the application, or restore Hydra from backup.",
    );
    expect(await h.ctx.db.auditLog.count({ where: { action: "reconciliation.restore", targetId: missing.id } })).toBe(0);

    await h.ctx.db.configurationHistory.deleteMany({ where: { entityType: "APPLICATION", entityId: inSync.id } });
    const noHistory = await admin.post(`/api/reconciliation/applications/${inSync.id}/restore`);
    expect(noHistory.status).toBe(409);
    expect(noHistory.body.error.message).toBe("No restorable configuration found in history");
  });

  it("restores from the newest parseable history version and records it", async () => {
    // the "stale" app is FAILED now but its Hydra client still exists: change it outside Thermis, then restore
    await h.ctx.hydra.patchClient(stale.clientId, [{ op: "replace", path: "/client_name", value: "changed outside" }]);
    const app = await h.ctx.db.application.findUniqueOrThrow({ where: { id: stale.id } });
    const versions = await h.ctx.db.configurationHistory.findMany({
      where: { entityType: "APPLICATION", entityId: stale.id },
      orderBy: { version: "desc" },
    });
    const res = await admin.post(`/api/reconciliation/applications/${stale.id}/restore`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.id ?? res.body.application?.id).toBe(stale.id);
    expect((await h.ctx.hydra.getClient(stale.clientId))?.client_name).toBe(`IT Recon Stale ${suffix}`);
    const entry = await h.ctx.db.auditLog.findFirstOrThrow({ where: { action: "reconciliation.restore", targetId: stale.id } });
    expect(entry).toMatchObject({ targetType: "application", targetName: app.name, details: { fromVersion: versions[0]!.version } });
  });

  it("requires system:reconcile", async () => {
    expect((await auditor.post("/api/reconciliation/run")).status).toBe(403);
    expect((await auditor.post(`/api/reconciliation/applications/${stale.id}/restore`)).status).toBe(403);
    expect((await auditor.del(`/api/reconciliation/orphans/${unmanagedId}`)).status).toBe(403);
  });
});
