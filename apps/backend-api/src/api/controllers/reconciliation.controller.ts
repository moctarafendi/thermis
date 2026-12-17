// HTTP endpoints for /api/reconciliation (PostgreSQL ↔ Hydra consistency).
import { Router } from "express";
import { z } from "zod";
import type { ReconciliationService } from "../../application/reconciliation/reconciliation.service.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";

export function reconciliationController(svc: ReconciliationService): Router {
  const r = Router();
  r.post("/run", requirePermission("system:reconcile"), async (req, res) => res.json(await svc.run(actorOf(req))));
  r.post("/applications/:id/restore", requirePermission("system:reconcile"), async (req, res) =>
    res.json(await svc.restore(uuidParam(req), actorOf(req))),
  );
  r.delete("/orphans/:clientId", requirePermission("system:reconcile"), async (req, res) => {
    await svc.deleteOrphan(parse(z.string().min(1).max(200), req.params.clientId), actorOf(req));
    res.status(204).end();
  });
  return r;
}
