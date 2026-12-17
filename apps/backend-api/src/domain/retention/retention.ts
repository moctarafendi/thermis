// Data retention (≈ Thermis.Domain/Retention). Plain types and pure functions only.
//
// Tables that grow with use and are never cleaned up by any feature. Fast-growing tables keep
// the short period (6 months by default), the others the long one (1 year by default).
// What each table keeps regardless of age is decided by the repository (see RetentionRepository):
// ConfigurationHistory always keeps the newest version of every entity, because reconciliation
// compares Hydra against it and restore re-applies it.

export const RETAINED_TABLES = [
  "AuthEvent",
  "AuditLog",
  "ConfigurationHistory",
  "TokenIssuanceStat",
  "ProviderHealthCheck",
  "AdminSession",
] as const;
export type RetainedTable = (typeof RETAINED_TABLES)[number];

export type RetentionClass = "short" | "long";

/** Which period each table keeps. Only AuthEvent grows with every sign-in. */
export const RETENTION_CLASS: Record<RetainedTable, RetentionClass> = {
  AuthEvent: "short",
  AuditLog: "long",
  ConfigurationHistory: "long",
  TokenIssuanceStat: "long",
  ProviderHealthCheck: "long",
  AdminSession: "long",
};

export interface RetentionPolicy {
  shortDays: number;
  longDays: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Rows older than the cutoff of their table may be deleted. */
export function retentionCutoffs(policy: RetentionPolicy, now: Date): Record<RetainedTable, Date> {
  const days = { short: policy.shortDays, long: policy.longDays };
  return Object.fromEntries(RETAINED_TABLES.map((t) => [t, new Date(now.getTime() - days[RETENTION_CLASS[t]] * DAY_MS)])) as Record<
    RetainedTable,
    Date
  >;
}
