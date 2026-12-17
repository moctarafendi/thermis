// HTTP endpoints for /api/email-domains (home-realm discovery mappings).
import { Router } from "express";
import { emailDomainInputSchema } from "@thermis/shared";
import type { EmailDomainService } from "../../application/email-domains/email-domain.service.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";

export function emailDomainsController(svc: EmailDomainService): Router {
  const r = Router();
  r.get("/", requirePermission("identity-providers:read"), async (_req, res) => res.json(await svc.list()));
  r.post("/", requirePermission("identity-providers:write"), async (req, res) =>
    res.status(201).json(await svc.create(parse(emailDomainInputSchema, req.body), actorOf(req))),
  );
  r.put("/:id", requirePermission("identity-providers:write"), async (req, res) =>
    res.json(await svc.update(uuidParam(req), parse(emailDomainInputSchema, req.body), actorOf(req))),
  );
  r.delete("/:id", requirePermission("identity-providers:write"), async (req, res) => {
    await svc.delete(uuidParam(req), actorOf(req));
    res.status(204).end();
  });
  return r;
}
