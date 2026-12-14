import { describe, expect, it } from "vitest";
import { DataRetentionService, type RetentionOptions } from "../../src/application/retention/data-retention.service.js";
import type { RetentionRepository } from "../../src/application/retention/ports.js";
import type { Actor } from "../../src/context.js";
import type { AuditEntry } from "../../src/domain/audit/audit-entry.js";
import type { RetainedTable } from "../../src/domain/retention/retention.js";

const policy = { shortDays: 180, longDays: 365 };
const options: RetentionOptions = { batchSize: 10, maxBatchesPerTable: 3, pauseMs: 0 };
const now = new Date("2026-12-12T00:00:00Z");
const noSleep = async () => {};

/** Each table holds `backlog[table]` old rows; purgeBatch takes up to `limit` of them. */
class FakeRepository implements RetentionRepository {
  calls: { table: RetainedTable; cutoff: Date; limit: number }[] = [];
  audits: { actor: Actor; entry: AuditEntry }[] = [];
  failOn = new Set<RetainedTable>();
  auditFails = false;
  onBatch: () => void = () => {};

  constructor(public backlog: Partial<Record<RetainedTable, number>> = {}) {}

  async purgeBatch(table: RetainedTable, cutoff: Date, limit: number): Promise<number> {
    this.calls.push({ table, cutoff, limit });
    if (this.failOn.has(table)) throw new Error(`canceling statement due to statement timeout (${table})`);
    const n = Math.min(limit, this.backlog[table] ?? 0);
    this.backlog[table] = (this.backlog[table] ?? 0) - n;
    this.onBatch();
    return n;
  }

  async audit(actor: Actor, entry: AuditEntry): Promise<void> {
    if (this.auditFails) throw new Error("audit insert failed");
    this.audits.push({ actor, entry });
  }
}

describe("data retention service", () => {
  it("deletes in batches until a batch comes back short, with each table's own cutoff", async () => {
    const repo = new FakeRepository({ AuthEvent: 25, AuditLog: 10 });
    const report = await new DataRetentionService(repo, policy, options, undefined, noSleep).run(now);

    expect(report!.deleted).toMatchObject({ AuthEvent: 25, AuditLog: 10, ConfigurationHistory: 0 });
    expect(report!.incomplete).toEqual([]);
    // 10 + 10 + 5 for AuthEvent; 10 + 0 for AuditLog (a full batch may have more behind it).
    expect(repo.calls.filter((c) => c.table === "AuthEvent")).toHaveLength(3);
    expect(repo.calls.filter((c) => c.table === "AuditLog")).toHaveLength(2);
    expect(repo.calls.find((c) => c.table === "AuthEvent")!.cutoff.toISOString()).toBe("2026-06-15T00:00:00.000Z");
    expect(repo.calls.find((c) => c.table === "AuditLog")!.cutoff.toISOString()).toBe("2025-12-12T00:00:00.000Z");
    expect(repo.calls.every((c) => c.limit === 10)).toBe(true);
  });

  it("stops a table at maxBatchesPerTable and reports it incomplete; the rest is left for the next run", async () => {
    const repo = new FakeRepository({ AuthEvent: 100 });
    const report = await new DataRetentionService(repo, policy, options, undefined, noSleep).run(now);
    expect(report!.deleted.AuthEvent).toBe(30);
    expect(report!.incomplete).toEqual(["AuthEvent"]);
    expect(repo.backlog.AuthEvent).toBe(70);
  });

  it("keeps cleaning the other tables when one fails, and audits the run as a failure", async () => {
    const repo = new FakeRepository({ AuditLog: 5, AdminSession: 3 });
    repo.failOn.add("AuditLog");
    const report = await new DataRetentionService(repo, policy, options, undefined, noSleep).run(now);
    expect(report!.failed).toEqual({ AuditLog: "canceling statement due to statement timeout (AuditLog)" });
    expect(report!.deleted.AdminSession).toBe(3);
    expect(repo.audits).toHaveLength(1);
    expect(repo.audits[0]!.entry).toMatchObject({ action: "data_retention.purged", targetType: "database", outcome: "FAILURE" });
  });

  it("writes one SYSTEM audit record with the counts, and none when nothing was deleted", async () => {
    const repo = new FakeRepository({ TokenIssuanceStat: 4 });
    await new DataRetentionService(repo, policy, options, undefined, noSleep).run(now);
    expect(repo.audits).toHaveLength(1);
    expect(repo.audits[0]!.actor.type).toBe("SYSTEM");
    expect(repo.audits[0]!.entry.outcome).toBe("SUCCESS");
    expect((repo.audits[0]!.entry.details as { deleted: Record<string, number> }).deleted.TokenIssuanceStat).toBe(4);

    const empty = new FakeRepository();
    await new DataRetentionService(empty, policy, options, undefined, noSleep).run(now);
    expect(empty.audits).toHaveLength(0);
  });

  it("reports an audit failure without losing the counts", async () => {
    const repo = new FakeRepository({ AuthEvent: 2 });
    repo.auditFails = true;
    const report = await new DataRetentionService(repo, policy, options, undefined, noSleep).run(now);
    expect(report!.deleted.AuthEvent).toBe(2);
    expect(report!.auditError).toBe("audit insert failed");
  });

  it("reports deleted rows per batch for metrics", async () => {
    const seen: [RetainedTable, number][] = [];
    const repo = new FakeRepository({ AuthEvent: 15 });
    await new DataRetentionService(repo, policy, options, (t, n) => seen.push([t, n]), noSleep).run(now);
    expect(seen).toEqual([
      ["AuthEvent", 10],
      ["AuthEvent", 5],
    ]);
  });

  it("stops after the batch in progress when aborted (shutdown)", async () => {
    const repo = new FakeRepository({ AuthEvent: 100, AuditLog: 100 });
    const abort = new AbortController();
    repo.onBatch = () => abort.abort();
    const report = await new DataRetentionService(repo, policy, options, undefined, noSleep).run(now, abort.signal);
    expect(repo.calls).toHaveLength(1);
    expect(report!.deleted.AuthEvent).toBe(10);
    expect(report!.incomplete).toContain("AuthEvent");
    expect(report!.incomplete).toContain("AuditLog");
  });

  it("does not start a second run while one is in progress", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const repo = new FakeRepository({ AuthEvent: 20 });
    const service = new DataRetentionService(repo, policy, options, undefined, () => gate);
    const first = service.run(now);
    await Promise.resolve();
    expect(await service.run(now)).toBeNull();
    release();
    expect((await first)!.deleted.AuthEvent).toBe(20);
    expect(await service.run(now)).not.toBeNull(); // free again afterwards
  });
});
