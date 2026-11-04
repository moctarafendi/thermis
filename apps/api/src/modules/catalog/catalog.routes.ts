import { Router } from "express";
import { apiResourceInputSchema, permissionInputSchema, scopeInputSchema, tokenPolicyInputSchema } from "@thermis/shared";
import type { AppContext } from "../../context.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";
import { CatalogService } from "./catalog.service.js";

export function scopeRouter(ctx: AppContext): Router {
  const r = Router();
  const svc = new CatalogService(ctx);
  r.get("/", requirePermission("scopes:read"), async (_req, res) => res.json(await svc.listScopes()));
  r.post("/", requirePermission("scopes:write"), async (req, res) => res.status(201).json(await svc.createScope(parse(scopeInputSchema, req.body), actorOf(req))));
  r.put("/:id", requirePermission("scopes:write"), async (req, res) => res.json(await svc.updateScope(uuidParam(req), parse(scopeInputSchema, req.body), actorOf(req))));
  r.delete("/:id", requirePermission("scopes:write"), async (req, res) => {
    await svc.deleteScope(uuidParam(req), actorOf(req));
    res.status(204).end();
  });
  return r;
}

export function apiResourceRouter(ctx: AppContext): Router {
  const r = Router();
  const svc = new CatalogService(ctx);
  r.get("/", requirePermission("scopes:read"), async (_req, res) => res.json(await svc.listResources()));
  r.post("/", requirePermission("scopes:write"), async (req, res) => res.status(201).json(await svc.createResource(parse(apiResourceInputSchema, req.body), actorOf(req))));
  r.put("/:id", requirePermission("scopes:write"), async (req, res) => res.json(await svc.updateResource(uuidParam(req), parse(apiResourceInputSchema, req.body), actorOf(req))));
  r.delete("/:id", requirePermission("scopes:write"), async (req, res) => {
    await svc.deleteResource(uuidParam(req), actorOf(req));
    res.status(204).end();
  });
  r.post("/:id/permissions", requirePermission("scopes:write"), async (req, res) =>
    res.status(201).json(await svc.addPermission(uuidParam(req), parse(permissionInputSchema, req.body), actorOf(req))),
  );
  r.delete("/:id/permissions/:permissionId", requirePermission("scopes:write"), async (req, res) => {
    await svc.deletePermission(uuidParam(req), uuidParam(req, "permissionId"), actorOf(req));
    res.status(204).end();
  });
  return r;
}

export function tokenPolicyRouter(ctx: AppContext): Router {
  const r = Router();
  const svc = new CatalogService(ctx);
  r.get("/", requirePermission("tokens:read"), async (_req, res) => res.json(await svc.listPolicies()));
  r.post("/", requirePermission("tokens:manage"), async (req, res) => res.status(201).json(await svc.createPolicy(parse(tokenPolicyInputSchema, req.body), actorOf(req))));
  r.put("/:id", requirePermission("tokens:manage"), async (req, res) => res.json(await svc.updatePolicy(uuidParam(req), parse(tokenPolicyInputSchema, req.body), actorOf(req))));
  r.delete("/:id", requirePermission("tokens:manage"), async (req, res) => {
    await svc.deletePolicy(uuidParam(req), actorOf(req));
    res.status(204).end();
  });
  return r;
}
