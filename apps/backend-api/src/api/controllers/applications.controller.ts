// HTTP endpoints for /api/applications (≈ ApplicationsController in ASP.NET Core).
// Only HTTP concerns here: route, permission, input validation, status code and headers.
// Business logic is in src/application/applications.
import { Router } from "express";
import {
  applicationInputSchema,
  applicationListQuerySchema,
  applicationPermissionsSchema,
  applicationUpdateSchema,
  disableSchema,
} from "@thermis/shared";
import type { ApplicationServices } from "../../composition-root.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";

export function applicationsController({ queries, commands }: ApplicationServices): Router {
  const r = Router();

  r.get("/", requirePermission("applications:read"), async (req, res) => {
    res.json(await queries.list(parse(applicationListQuerySchema, req.query)));
  });

  r.get("/endpoints", requirePermission("applications:read"), async (_req, res) => {
    res.json(await queries.endpoints());
  });

  r.post("/", requirePermission("applications:write"), async (req, res) => {
    const data = parse(applicationInputSchema, req.body);
    const result = await commands.create(data, actorOf(req));
    res.setHeader("cache-control", "no-store");
    res.status(201).json(result);
  });

  r.get("/:id", requirePermission("applications:read"), async (req, res) => {
    res.json(await queries.get(uuidParam(req)));
  });

  r.put("/:id", requirePermission("applications:write"), async (req, res) => {
    const { version, ...data } = parse(applicationUpdateSchema, req.body);
    const result = await commands.update(uuidParam(req), data, version, actorOf(req));
    res.setHeader("cache-control", "no-store");
    res.json(result);
  });

  r.delete("/:id", requirePermission("applications:delete"), async (req, res) => {
    await commands.delete(uuidParam(req), actorOf(req));
    res.status(204).end();
  });

  r.post("/:id/rotate-secret", requirePermission("applications:credentials"), async (req, res) => {
    const result = await commands.rotateSecret(uuidParam(req), actorOf(req));
    res.setHeader("cache-control", "no-store");
    res.json(result);
  });

  r.post("/:id/disable", requirePermission("applications:write"), async (req, res) => {
    const { reason } = parse(disableSchema, req.body ?? {});
    res.json(await commands.disable(uuidParam(req), reason, actorOf(req)));
  });

  r.post("/:id/enable", requirePermission("applications:write"), async (req, res) => {
    await commands.enable(uuidParam(req), actorOf(req));
    res.json({ ok: true });
  });

  r.put("/:id/permissions", requirePermission("applications:write"), async (req, res) => {
    const { permissionIds } = parse(applicationPermissionsSchema, req.body);
    res.json(await commands.setPermissions(uuidParam(req), permissionIds, actorOf(req)));
  });

  r.get("/:id/history", requirePermission("applications:read"), async (req, res) => {
    res.json(await queries.history(uuidParam(req)));
  });

  r.get("/:id/activity", requirePermission("applications:read"), async (req, res) => {
    res.json(await queries.activity(uuidParam(req)));
  });

  return r;
}
