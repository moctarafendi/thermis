// HTTP endpoints for /api/audit-logs (read-only search of the audit log).
import { Router } from "express";
import { auditQuerySchema } from "@thermis/shared";
import type { AuditLogQueryService } from "../../application/audit/audit-log-query.service.js";
import { parse, requirePermission } from "../../http/middleware.js";

export function auditLogsController(svc: AuditLogQueryService): Router {
  const r = Router();
  r.get("/", requirePermission("audit:read"), async (req, res) => res.json(await svc.search(parse(auditQuerySchema, req.query))));
  r.get("/actions", requirePermission("audit:read"), async (_req, res) => res.json(await svc.actions()));
  return r;
}
