// Deletes rows past their retention period from the tables that grow with use (see
// domain/retention). The API schedules it once a day; it is safe to run at any time and from more
// than one instance, because each batch only deletes rows that are already past their cutoff.
//
// Rows are deleted in small batches with a pause in between, so no statement holds locks for long
// or runs into DATABASE_STATEMENT_TIMEOUT_MS, and a large backlog (the first run on an old
// database) is spread over several days by maxBatchesPerTable instead of one long run.
import { SYSTEM_ACTOR } from "../../context.js";
import { RETAINED_TABLES, retentionCutoffs, type RetainedTable, type RetentionPolicy } from "../../domain/retention/retention.js";
import type { RetentionRepository } from "./ports.js";

export interface RetentionOptions {
  /** Rows per DELETE statement. */
  batchSize: number;
  /** Upper bound per table and run; what is left is deleted on the next run. */
  maxBatchesPerTable: number;
  /** Pause between two batches of the same table. */
  pauseMs: number;
}

export const DEFAULT_RETENTION_OPTIONS: RetentionOptions = { batchSize: 5_000, maxBatchesPerTable: 200, pauseMs: 100 };

export interface RetentionReport {
  cutoffs: Record<RetainedTable, Date>;
  deleted: Record<RetainedTable, number>;
  /** Tables that still had rows past their cutoff when the run stopped (batch limit or shutdown). */
  incomplete: RetainedTable[];
  /** Tables whose cleanup failed, with the error message. The other tables are still cleaned. */
  failed: Partial<Record<RetainedTable, string>>;
  /** Set when writing the audit record failed; the deletions themselves are done. */
  auditError?: string;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class DataRetentionService {
  private running = false;

  constructor(
    private readonly repository: RetentionRepository,
    private readonly policy: RetentionPolicy,
    private readonly options: RetentionOptions = DEFAULT_RETENTION_OPTIONS,
    /** Called after every batch, for metrics. */
    private readonly onDeleted: (table: RetainedTable, rows: number) => void = () => {},
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Runs one cleanup. Returns null (and does nothing) while a previous run is still going. */
  async run(now: Date = new Date(), signal?: AbortSignal): Promise<RetentionReport | null> {
    if (this.running) return null;
    this.running = true;
    try {
      return await this.purgeAll(now, signal);
    } finally {
      this.running = false;
    }
  }

  private async purgeAll(now: Date, signal?: AbortSignal): Promise<RetentionReport> {
    const cutoffs = retentionCutoffs(this.policy, now);
    const report: RetentionReport = {
      cutoffs,
      deleted: Object.fromEntries(RETAINED_TABLES.map((t) => [t, 0])) as Record<RetainedTable, number>,
      incomplete: [],
      failed: {},
    };

    for (const table of RETAINED_TABLES) {
      try {
        if (!(await this.purgeTable(table, cutoffs[table], report, signal))) report.incomplete.push(table);
      } catch (err) {
        report.failed[table] = message(err);
      }
    }

    const total = Object.values(report.deleted).reduce((a, b) => a + b, 0);
    const failedTables = Object.keys(report.failed);
    if (total > 0 || failedTables.length > 0) {
      try {
        await this.repository.audit(SYSTEM_ACTOR, {
          action: "data_retention.purged",
          targetType: "database",
          outcome: failedTables.length > 0 ? "FAILURE" : "SUCCESS",
          details: {
            shortDays: this.policy.shortDays,
            longDays: this.policy.longDays,
            cutoffs: Object.fromEntries(Object.entries(cutoffs).map(([t, d]) => [t, d.toISOString()])),
            deleted: report.deleted,
            incomplete: report.incomplete,
            failed: report.failed,
          },
        });
      } catch (err) {
        report.auditError = message(err);
      }
    }
    return report;
  }

  /** True when every row past the cutoff is gone, false when the run stopped before that. */
  private async purgeTable(table: RetainedTable, cutoff: Date, report: RetentionReport, signal?: AbortSignal): Promise<boolean> {
    const { batchSize, maxBatchesPerTable, pauseMs } = this.options;
    for (let batch = 0; batch < maxBatchesPerTable; batch++) {
      if (signal?.aborted) return false;
      const rows = await this.repository.purgeBatch(table, cutoff, batchSize);
      report.deleted[table] += rows;
      if (rows > 0) this.onDeleted(table, rows);
      if (rows < batchSize) return true;
      await this.sleep(pauseMs);
    }
    return false;
  }
}
