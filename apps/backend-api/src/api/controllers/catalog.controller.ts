// HTTP endpoints for the catalog: /api/scopes, /api/api-resources, /api/token-policies.
// HTTP only (permission, body validation, status codes); the use cases live in application/catalog.
import { Router } from "express";
import { apiResourceInputSchema, permissionInputSchema, scopeInputSchema, tokenPolicyInputSchema } from "@thermis/shared";
import type { ApiResourceService } from "../../application/catalog/api-resource.service.js";
import type { ScopeService } from "../../application/catalog/scope.service.js";
import type { TokenPolicyService } from "../../application/catalog/token-policy.service.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";

export function scopesController(svc: ScopeService): Router {
  const r = Router();
  r.get("/", requirePermission("scopes:read"), async (_req, res) => res.json(await svc.list()));
  r.post("/", requirePermission("scopes:write"), async (req, res) =>
    res.status(201).json(await svc.create(parse(scopeInputSchema, req.body), actorOf(req))),
  );
  r.put("/:id", requirePermission("scopes:write"), async (req, res) =>
    res.json(await svc.update(uuidParam(req), parse(scopeInputSchema, req.body), actorOf(req))),
  );
  r.delete("/:id", requirePermission("scopes:write"), async (req, res) => {
    await svc.delete(uuidParam(req), actorOf(req));
    res.status(204).end();
  });
  return r;
}

/** API resources share the scope permissions. */
export function apiResourcesController(svc: ApiResourceService): Router {
  const r = Router();
  r.get("/", requirePermission("scopes:read"), async (_req, res) => res.json(await svc.list()));
  r.post("/", requirePermission("scopes:write"), async (req, res) =>
    res.status(201).json(await svc.create(parse(apiResourceInputSchema, req.body), actorOf(req))),
  );
  r.put("/:id", requirePermission("scopes:write"), async (req, res) =>
    res.json(await svc.update(uuidParam(req), parse(apiResourceInputSchema, req.body), actorOf(req))),
  );
  r.delete("/:id", requirePermission("scopes:write"), async (req, res) => {
    await svc.delete(uuidParam(req), actorOf(req));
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

export function tokenPoliciesController(svc: TokenPolicyService): Router {
  const r = Router();
  r.get("/", requirePermission("tokens:read"), async (_req, res) => res.json(await svc.list()));
  r.post("/", requirePermission("tokens:manage"), async (req, res) =>
    res.status(201).json(await svc.create(parse(tokenPolicyInputSchema, req.body), actorOf(req))),
  );
  r.put("/:id", requirePermission("tokens:manage"), async (req, res) =>
    res.json(await svc.update(uuidParam(req), parse(tokenPolicyInputSchema, req.body), actorOf(req))),
  );
  r.delete("/:id", requirePermission("tokens:manage"), async (req, res) => {
    await svc.delete(uuidParam(req), actorOf(req));
    res.status(204).end();
  });
  return r;
}
