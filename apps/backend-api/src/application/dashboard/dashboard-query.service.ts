// Read side of the portal dashboard: the summary cards and the detail behind "Sign-ins" and "Tokens issued".
import type { DashboardDto, SignInEventsDto, TokenUsageDto, signInEventsQuerySchema, tokenUsageQuerySchema } from "@thermis/shared";
import type { z } from "zod";
import {
  applicationFigures,
  hourBuckets,
  OUTCOME_TYPES,
  outcomeOf,
  providerFigures,
  SIGN_IN_TYPES,
  signInFigures,
  tokenFigures,
  tokenUsageRows,
  tokenUsageSeries,
} from "../../domain/dashboard/dashboard.js";
import { toAuditLogItem } from "../audit/audit-log-query.service.js";
import type { DashboardReadModel, HydraStatusProbe } from "./ports.js";

export type SignInQuery = z.output<typeof signInEventsQuerySchema>;
export type TokenUsageQuery = z.output<typeof tokenUsageQuerySchema>;

const SUMMARY_HOURS = 24;
const RECENT_ACTIVITY = 10;
const HOUR = 3600_000;

export class DashboardQueryService {
  constructor(
    private readonly readModel: DashboardReadModel,
    private readonly hydra: HydraStatusProbe,
  ) {}

  async summary(): Promise<DashboardDto> {
    const now = Date.now();
    const since = new Date(now - SUMMARY_HOURS * HOUR);
    const [apps, providers, authEvents, stats, recent, hydraVersion] = await Promise.all([
      this.readModel.applicationCounts(),
      this.readModel.providers(),
      this.readModel.authEventsByHour(since),
      this.readModel.tokenStats(since),
      this.readModel.recentAudit(RECENT_ACTIVITY),
      this.hydra.version(),
    ]);
    let issuer: string | null = null;
    try {
      issuer = (await this.hydra.discovery()).issuer;
    } catch {
      /* Hydra public unreachable */
    }
    const buckets = hourBuckets(SUMMARY_HOURS, Date.now());
    return {
      applications: applicationFigures(apps.byStatus, apps.byType),
      identityProviders: providerFigures(providers),
      authentication: signInFigures(authEvents, buckets),
      tokens: tokenFigures(stats, buckets),
      providerHealth: providers.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        status: p.healthStatus,
        lastHealthCheckAt: p.lastHealthCheckAt?.toISOString() ?? null,
      })),
      recentActivity: recent.map(toAuditLogItem),
      hydra: { reachable: hydraVersion !== null, version: hydraVersion, issuer },
    };
  }

  /** The individual LOGIN_* events of the window, newest first. */
  async signIns(q: SignInQuery): Promise<SignInEventsDto> {
    const types = q.outcome === "all" ? SIGN_IN_TYPES : [OUTCOME_TYPES[q.outcome]];
    const { countsByType, total, rows } = await this.readModel.signIns({
      since: new Date(Date.now() - q.hours * HOUR),
      q: q.q,
      types,
      page: q.page,
      pageSize: q.pageSize,
    });
    const clientIds = [...new Set(rows.map((e) => e.clientId).filter((c): c is string => !!c))];
    const providerIds = [...new Set(rows.map((e) => e.providerId).filter((p): p is string => !!p))];
    const [appByClient, providerById] = await Promise.all([
      this.readModel.applicationsByClient(clientIds),
      this.readModel.providerNames(providerIds),
    ]);
    const count = (t: string) => countsByType.find((g) => g.type === t)?.count ?? 0;
    return {
      windowHours: q.hours,
      total,
      page: q.page,
      pageSize: q.pageSize,
      counts: { success: count("LOGIN_SUCCESS"), failure: count("LOGIN_FAILURE"), rejected: count("LOGIN_REJECTED") },
      items: rows.map((e) => ({
        id: e.id,
        outcome: outcomeOf(e.type),
        createdAt: e.createdAt.toISOString(),
        clientId: e.clientId,
        applicationId: (e.clientId && appByClient.get(e.clientId)?.id) || null,
        applicationName: (e.clientId && appByClient.get(e.clientId)?.name) || null,
        providerId: e.providerId,
        providerName: (e.providerId && providerById.get(e.providerId)) || null,
        subject: e.subject,
        reason: e.reason,
      })),
    };
  }

  /**
   * Token counters per application and grant type. The token hook stores hourly counters only
   * (no per-token records, no token material), so this is the available granularity.
   */
  async tokenUsage(q: TokenUsageQuery): Promise<TokenUsageDto> {
    const stats = await this.readModel.tokenStats(new Date(Date.now() - q.hours * HOUR));
    const appByClient = await this.readModel.applicationsByClient([...new Set(stats.map((s) => s.clientId))]);
    return {
      windowHours: q.hours,
      total: stats.reduce((a, s) => a + s.count, 0),
      denied: stats.reduce((a, s) => a + s.denied, 0),
      rows: tokenUsageRows(stats, appByClient),
      series: tokenUsageSeries(stats, hourBuckets(q.hours, Date.now())),
    };
  }
}
