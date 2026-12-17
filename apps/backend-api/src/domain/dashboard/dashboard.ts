// Dashboard figures (≈ Thermis.Domain/Dashboard). Pure aggregation over rows the read model
// returns: no database, Hydra or clock access (the caller passes `now`).
import type { SignInOutcome, TokenUsageDto } from "@thermis/shared";

const HOUR = 3600_000;

/** ISO start of each of the last `count` whole hours (UTC), oldest first, ending with the current hour. */
export function hourBuckets(count: number, now: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(now - (count - 1 - i) * HOUR);
    d.setUTCMinutes(0, 0, 0);
    return d.toISOString();
  });
}

export const OUTCOME_TYPES = { success: "LOGIN_SUCCESS", failure: "LOGIN_FAILURE", rejected: "LOGIN_REJECTED" } as const;
export const SIGN_IN_TYPES: string[] = Object.values(OUTCOME_TYPES);
const TYPE_OUTCOME: Record<string, SignInOutcome> = { LOGIN_SUCCESS: "success", LOGIN_FAILURE: "failure", LOGIN_REJECTED: "rejected" };

/** Outcome shown for an AuthEvent type (anything unexpected counts as a failure). */
export function outcomeOf(type: string): SignInOutcome {
  return TYPE_OUTCOME[type] ?? "failure";
}

// ─────────── summary ───────────

export function applicationFigures(byStatus: { status: string; count: number }[], byType: { type: string; count: number }[]) {
  const n = (s: string) => byStatus.find((x) => x.status === s)?.count ?? 0;
  return {
    total: byStatus.reduce((a, x) => a + x.count, 0),
    active: n("ACTIVE"),
    disabled: n("DISABLED"),
    // a stuck PROVISIONING app needs the same attention as a FAILED one
    failed: n("FAILED") + n("PROVISIONING"),
    byType: Object.fromEntries(byType.map((x) => [x.type, x.count])),
  };
}

export function providerFigures(providers: { status: string; healthStatus: string }[]) {
  return {
    total: providers.length,
    active: providers.filter((p) => p.status === "ACTIVE").length,
    byHealth: providers.reduce<Record<string, number>>((acc, p) => ({ ...acc, [p.healthStatus]: (acc[p.healthStatus] ?? 0) + 1 }), {}),
  };
}

/** AuthEvents counted per hour and type. */
export interface HourlyEventCount {
  bucket: Date;
  type: string;
  n: number;
}

export function signInFigures(events: HourlyEventCount[], buckets: string[]) {
  const sumType = (t: string) => events.filter((e) => e.type === t).reduce((a, e) => a + e.n, 0);
  return {
    last24h: { success: sumType("LOGIN_SUCCESS"), failure: sumType("LOGIN_FAILURE"), rejected: sumType("LOGIN_REJECTED") },
    series: buckets.map((bucket) => {
      const rows = events.filter((e) => new Date(e.bucket).toISOString() === bucket);
      const n = (t: string) => rows.find((x) => x.type === t)?.n ?? 0;
      // the chart has two lines: rejected attempts are drawn as failures
      return { bucket, success: n("LOGIN_SUCCESS"), failure: n("LOGIN_FAILURE") + n("LOGIN_REJECTED") };
    }),
  };
}

/** Hourly token counter written by the token hook (no per-token records). */
export interface TokenStat {
  clientId: string;
  grantType: string;
  bucketStart: Date;
  count: number;
  denied: number;
}

export function tokenFigures(stats: TokenStat[], buckets: string[]) {
  const byGrantType: Record<string, number> = {};
  for (const s of stats) byGrantType[s.grantType] = (byGrantType[s.grantType] ?? 0) + s.count;
  return {
    last24h: stats.reduce((a, s) => a + s.count, 0),
    denied24h: stats.reduce((a, s) => a + s.denied, 0),
    byGrantType,
    series: buckets.map((bucket) => ({
      bucket,
      count: stats.filter((s) => s.bucketStart.toISOString() === bucket).reduce((a, s) => a + s.count, 0),
    })),
  };
}

// ─────────── token usage detail ───────────

export type ApplicationRef = { id: string; name: string };

/** Counters per client and grant type, largest first (then by application name / client id). */
export function tokenUsageRows(stats: TokenStat[], appByClient: Map<string, ApplicationRef>): TokenUsageDto["rows"] {
  const grouped = new Map<string, TokenUsageDto["rows"][number]>();
  for (const s of stats) {
    const key = `${s.clientId}\u0000${s.grantType}`;
    const last = s.bucketStart.toISOString();
    const app = appByClient.get(s.clientId);
    const row = grouped.get(key) ?? {
      clientId: s.clientId,
      applicationId: app?.id ?? null,
      applicationName: app?.name ?? null,
      grantType: s.grantType,
      count: 0,
      denied: 0,
      lastBucket: last,
    };
    row.count += s.count;
    row.denied += s.denied;
    if (last > row.lastBucket) row.lastBucket = last;
    grouped.set(key, row);
  }
  return [...grouped.values()].sort(
    (a, b) => b.count - a.count || (a.applicationName ?? a.clientId).localeCompare(b.applicationName ?? b.clientId),
  );
}

export function tokenUsageSeries(stats: TokenStat[], buckets: string[]) {
  return buckets.map((bucket) => {
    const inBucket = stats.filter((s) => s.bucketStart.toISOString() === bucket);
    return { bucket, count: inBucket.reduce((a, s) => a + s.count, 0), denied: inBucket.reduce((a, s) => a + s.denied, 0) };
  });
}
