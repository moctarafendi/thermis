import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { discoveryRequestSchema, identityProviderInputSchema, identityProviderUpdateSchema } from "@thermis/shared";
import type { AppContext } from "../../context.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";
import { IdentityProviderService } from "./identity-provider.service.js";

export function identityProviderRouter(ctx: AppContext): Router {
  const r = Router();
  const svc = new IdentityProviderService(ctx);
  // Outbound network calls: throttle harder than ordinary API traffic.
  const outbound = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false, keyGenerator: (req) => req.admin?.id ?? ipKeyGenerator(req.ip ?? "") });

  r.get("/", requirePermission("identity-providers:read"), async (_req, res) => res.json(await svc.list()));

  const requested = (what: string, req: { id?: unknown; admin?: { id?: string }; body?: Record<string, unknown> }) =>
    ctx.logger.info({ reqId: req.id, adminId: req.admin?.id, type: req.body?.type, name: req.body?.name, slug: req.body?.slug ?? null }, `identity provider ${what} requested`);

  r.post("/discover", requirePermission("identity-providers:write"), outbound, async (req, res) => {
    requested("discovery", req);
    res.json(await svc.discover(parse(discoveryRequestSchema, req.body)));
  });

  r.post("/test", requirePermission("identity-providers:write"), outbound, async (req, res) => {
    requested("test (unsaved)", req);
    res.json(await svc.testDraft(parse(identityProviderInputSchema, req.body)));
  });

  r.post("/", requirePermission("identity-providers:write"), outbound, async (req, res) => {
    res.status(201).json(await svc.create(parse(identityProviderInputSchema, req.body), actorOf(req)));
  });

  r.get("/:id", requirePermission("identity-providers:read"), async (req, res) => res.json(await svc.get(uuidParam(req))));

  r.put("/:id", requirePermission("identity-providers:write"), outbound, async (req, res) => {
    const { version, provider } = parse(identityProviderUpdateSchema, req.body);
    res.json(await svc.update(uuidParam(req), provider, version, actorOf(req)));
  });

  r.delete("/:id", requirePermission("identity-providers:write"), async (req, res) => {
    await svc.delete(uuidParam(req), actorOf(req));
    res.status(204).end();
  });

  r.post("/:id/test", requirePermission("identity-providers:read"), outbound, async (req, res) => {
    ctx.logger.info({ reqId: req.id, adminId: req.admin?.id, providerId: req.params.id }, "identity provider test (saved) requested");
    res.json(await svc.test(uuidParam(req), actorOf(req)));
  });

  r.get("/:id/history", requirePermission("identity-providers:read"), async (req, res) => res.json(await svc.history(uuidParam(req))));

  return r;
}
