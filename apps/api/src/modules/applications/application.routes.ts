import { Router } from "express";
import {
  applicationInputSchema,
  applicationListQuerySchema,
  applicationPermissionsSchema,
  applicationUpdateSchema,
  disableSchema,
} from "@thermis/shared";
import type { AppContext } from "../../context.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";
import { ApplicationService } from "./application.service.js";

export function applicationRouter(ctx: AppContext): Router {
  const r = Router();
  const svc = new ApplicationService(ctx);

  r.get("/", requirePermission("applications:read"), async (req, res) => {
    res.json(await svc.list(parse(applicationListQuerySchema, req.query)));
  });

  r.get("/endpoints", requirePermission("applications:read"), async (_req, res) => {
    res.json(await svc.endpoints());
  });

  r.post("/", requirePermission("applications:write"), async (req, res) => {
    const data = parse(applicationInputSchema, req.body);
    const result = await svc.create(data, actorOf(req));
    res.setHeader("cache-control", "no-store");
    res.status(201).json(result);
  });

  r.get("/:id", requirePermission("applications:read"), async (req, res) => {
    res.json(await svc.get(uuidParam(req)));
  });

  r.put("/:id", requirePermission("applications:write"), async (req, res) => {
    const { version, ...data } = parse(applicationUpdateSchema, req.body);
    const result = await svc.update(uuidParam(req), data, version, actorOf(req));
    res.setHeader("cache-control", "no-store");
    res.json(result);
  });

  r.delete("/:id", requirePermission("applications:delete"), async (req, res) => {
    await svc.delete(uuidParam(req), actorOf(req));
    res.status(204).end();
  });

  r.post("/:id/rotate-secret", requirePermission("applications:credentials"), async (req, res) => {
    const result = await svc.rotateSecret(uuidParam(req), actorOf(req));
    res.setHeader("cache-control", "no-store");
    res.json(result);
  });

  r.post("/:id/disable", requirePermission("applications:write"), async (req, res) => {
    const { reason } = parse(disableSchema, req.body ?? {});
    res.json(await svc.disable(uuidParam(req), reason, actorOf(req)));
  });

  r.post("/:id/enable", requirePermission("applications:write"), async (req, res) => {
    await svc.enable(uuidParam(req), actorOf(req));
    res.json({ ok: true });
  });

  r.put("/:id/permissions", requirePermission("applications:write"), async (req, res) => {
    const { permissionIds } = parse(applicationPermissionsSchema, req.body);
    res.json(await svc.setPermissions(uuidParam(req), permissionIds, actorOf(req)));
  });

  r.get("/:id/history", requirePermission("applications:read"), async (req, res) => {
    res.json(await svc.history(uuidParam(req)));
  });

  r.get("/:id/activity", requirePermission("applications:read"), async (req, res) => {
    res.json(await svc.activity(uuidParam(req)));
  });

  return r;
}
