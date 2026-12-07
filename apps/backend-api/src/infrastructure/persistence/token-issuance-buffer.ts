import type { Logger } from "pino";
import { Prisma, type Db } from "../../lib/prisma.js";

interface Pending {
  clientId: string;
  grantType: string;
  bucketStart: Date;
  count: number;
  denied: number;
}

/**
 * Token issuance statistics (dashboard), counted in memory and written in batches.
 *
 * The token hook runs on every token Hydra issues. Writing one UPSERT per token makes every request
 * of a busy client wait for the row lock of the same (client, grant, hour) row. Instead the counts are
 * summed here and flushed every `intervalMs` as a single multi-row UPSERT. A failed flush puts the
 * counts back, so nothing is lost while the database is briefly unreachable; on shutdown call stop().
 */
export class TokenIssuanceBuffer {
  private pending = new Map<string, Pending>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;

  constructor(
    private readonly db: Db,
    private readonly logger: Logger,
    private readonly intervalMs = 5_000,
  ) {}

  start(): this {
    if (!this.timer) {
      this.timer = setInterval(() => void this.flush(), this.intervalMs);
      this.timer.unref();
    }
    return this;
  }

  record(clientId: string, grantType: string, denied: boolean, at = new Date()): void {
    const bucketStart = new Date(at);
    bucketStart.setUTCMinutes(0, 0, 0);
    const key = `${clientId}\u0000${grantType}\u0000${bucketStart.getTime()}`;
    const row = this.pending.get(key) ?? { clientId, grantType, bucketStart, count: 0, denied: 0 };
    if (denied) row.denied++;
    else row.count++;
    this.pending.set(key, row);
  }

  /** Writes everything counted so far. Concurrent calls share one write. */
  flush(): Promise<void> {
    this.flushing ??= this.write().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }

  private async write(): Promise<void> {
    if (this.pending.size === 0) return;
    const batch = this.pending;
    this.pending = new Map();
    const rows = [...batch.values()].map((r) => Prisma.sql`(${r.clientId}, ${r.grantType}, ${r.bucketStart}, ${r.count}, ${r.denied})`);
    try {
      await this.db.$executeRaw`
        INSERT INTO "TokenIssuanceStat" ("clientId", "grantType", "bucketStart", "count", "denied")
        VALUES ${Prisma.join(rows)}
        ON CONFLICT ("clientId", "grantType", "bucketStart")
        DO UPDATE SET "count" = "TokenIssuanceStat"."count" + EXCLUDED."count",
                      "denied" = "TokenIssuanceStat"."denied" + EXCLUDED."denied"`;
    } catch (err) {
      // Keep the counts for the next attempt (merged with anything recorded meanwhile).
      for (const [key, r] of batch) {
        const cur = this.pending.get(key);
        if (cur) {
          cur.count += r.count;
          cur.denied += r.denied;
        } else this.pending.set(key, r);
      }
      this.logger.warn({ err, rows: batch.size }, "could not record token issuance statistics, will retry");
    }
  }
}
