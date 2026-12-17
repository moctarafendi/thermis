// HTTP endpoints for /api/dashboard (read-only).
import { Router } from "express";
import { signInEventsQuerySchema, tokenUsageQuerySchema } from "@thermis/shared";
import type { DashboardQueryService } from "../../application/dashboard/dashboard-query.service.js";
import { parse, requirePermission } from "../../http/middleware.js";

export function dashboardController(svc: DashboardQueryService): Router {
  const r = Router();
  r.get("/", requirePermission("dashboard:read"), async (_req, res) => res.json(await svc.summary()));
  // Detail behind the "Sign-ins" card.
  r.get("/sign-ins", requirePermission("dashboard:read"), async (req, res) =>
    res.json(await svc.signIns(parse(signInEventsQuerySchema, req.query))),
  );
  // Detail behind the "Tokens issued" card.
  r.get("/tokens", requirePermission("dashboard:read"), async (req, res) =>
    res.json(await svc.tokenUsage(parse(tokenUsageQuerySchema, req.query))),
  );
  return r;
}
