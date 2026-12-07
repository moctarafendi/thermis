// Read side of the audit log (the portal's "Audit log" page).
import type { AuditLogDto, Paginated } from "@thermis/shared";
import type { AuditLogRecord } from "../../domain/audit/audit-entry.js";
import type { AuditLogQuery, AuditLogRepository } from "./ports.js";

/** Response item: every stored column (userAgent included), with the time as an ISO string. */
export type AuditLogItem = AuditLogDto & { userAgent: string | null };

export function toAuditLogItem(r: AuditLogRecord): AuditLogItem {
  return { ...r, createdAt: r.createdAt.toISOString() };
}

export class AuditLogQueryService {
  constructor(private readonly repository: AuditLogRepository) {}

  async search(query: AuditLogQuery): Promise<Paginated<AuditLogItem>> {
    const { total, rows } = await this.repository.search(query);
    return { total, page: query.page, pageSize: query.pageSize, items: rows.map(toAuditLogItem) };
  }

  actions(): Promise<string[]> {
    return this.repository.listActions();
  }
}
