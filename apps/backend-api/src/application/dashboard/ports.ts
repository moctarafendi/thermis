// Contracts the dashboard queries depend on (≈ Thermis.Application/Dashboard/Interfaces).
import type { HealthStatus, IdentityProviderType } from "@thermis/shared";
import type { AuditLogRecord } from "../../domain/audit/audit-entry.js";
import type { ApplicationRef, HourlyEventCount, TokenStat } from "../../domain/dashboard/dashboard.js";

export interface ProviderHealthRow {
  id: string;
  name: string;
  type: IdentityProviderType;
  status: string;
  healthStatus: HealthStatus;
  lastHealthCheckAt: Date | null;
}

export interface SignInEvent {
  id: string;
  type: string;
  clientId: string | null;
  providerId: string | null;
  subject: string | null;
  reason: string | null;
  createdAt: Date;
}

export interface SignInFilter {
  since: Date;
  /** Case-insensitive "contains" on subject, reason or client id. */
  q?: string;
  /** AuthEvent types to list. */
  types: string[];
  page: number;
  pageSize: number;
}

/** Read-only queries behind the dashboard. */
export interface DashboardReadModel {
  applicationCounts(): Promise<{ byStatus: { status: string; count: number }[]; byType: { type: string; count: number }[] }>;
  /** Sorted by display order. */
  providers(): Promise<ProviderHealthRow[]>;
  authEventsByHour(since: Date): Promise<HourlyEventCount[]>;
  tokenStats(since: Date): Promise<TokenStat[]>;
  recentAudit(take: number): Promise<AuditLogRecord[]>;
  /**
   * Sign-in events matching the filter, newest first, one page; `countsByType` counts every
   * LOGIN_* type of the window and search (ignoring `types`) for the outcome tabs.
   */
  signIns(filter: SignInFilter): Promise<{ countsByType: { type: string; count: number }[]; total: number; rows: SignInEvent[] }>;
  applicationsByClient(clientIds: string[]): Promise<Map<string, ApplicationRef>>;
  providerNames(providerIds: string[]): Promise<Map<string, string>>;
}

export interface HydraStatusProbe {
  /** Null when Hydra admin is unreachable. */
  version(): Promise<string | null>;
  /** Throws when Hydra public is unreachable. */
  discovery(): Promise<{ issuer: string }>;
}
