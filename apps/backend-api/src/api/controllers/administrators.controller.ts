// HTTP endpoints for /api/administrators: portal administrators (administrators:* permissions)
// and, under /local-accounts, the built-in local identity accounts (identity-providers:* permissions).
import { Router, type Request } from "express";
import { administratorInputSchema, administratorUpdateSchema, localAccountInputSchema } from "@thermis/shared";
import { z } from "zod";
import type { AdministratorService } from "../../application/administrators/administrator.service.js";
import type { LocalMfaService } from "../../application/login-support/local-mfa.service.js";
import type { LocalAccountService } from "../../application/administrators/local-account.service.js";
import type { Caller } from "../../domain/administrators/administrator.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";

const callerOf = (req: Request): Caller => ({ id: req.admin!.id, roles: req.admin!.roles });

export function administratorsController(
  admins: AdministratorService,
  localAccounts: LocalAccountService,
  localMfa: LocalMfaService,
): Router {
  const r = Router();

  r.get("/roles", requirePermission("administrators:read"), (_req, res) => res.json(admins.roles()));
  r.get("/", requirePermission("administrators:read"), async (_req, res) => res.json(await admins.list()));
  r.post("/", requirePermission("administrators:manage"), async (req, res) =>
    res.status(201).json(await admins.invite(parse(administratorInputSchema, req.body), actorOf(req))),
  );
  r.put("/:id", requirePermission("administrators:manage"), async (req, res) => {
    const id = uuidParam(req);
    await admins.update(id, parse(administratorUpdateSchema, req.body), callerOf(req), actorOf(req));
    res.json({ ok: true });
  });
  r.delete("/:id", requirePermission("administrators:manage"), async (req, res) => {
    await admins.delete(uuidParam(req), callerOf(req), actorOf(req));
    res.status(204).end();
  });

  // ─────────── built-in local identity accounts ───────────

  r.get("/local-accounts", requirePermission("identity-providers:read"), async (_req, res) => res.json(await localAccounts.list()));
  r.post("/local-accounts", requirePermission("identity-providers:write"), async (req, res) =>
    res.status(201).json(await localAccounts.create(parse(localAccountInputSchema, req.body), actorOf(req))),
  );
  r.post("/local-accounts/:id/reset-password", requirePermission("identity-providers:write"), async (req, res) => {
    const id = uuidParam(req);
    const { password } = parse(localAccountInputSchema.pick({ password: true }), req.body);
    await localAccounts.resetPassword(id, password, actorOf(req));
    res.json({ ok: true });
  });
  r.post("/local-accounts/:id/reset-mfa", requirePermission("identity-providers:write"), async (req, res) => {
    await localMfa.reset(uuidParam(req), actorOf(req));
    res.json({ ok: true });
  });
  r.post("/local-accounts/:id/status", requirePermission("identity-providers:write"), async (req, res) => {
    const id = uuidParam(req);
    const { status } = parse(z.object({ status: z.enum(["ACTIVE", "DISABLED"]) }), req.body);
    await localAccounts.setStatus(id, status, actorOf(req));
    res.json({ ok: true });
  });

  return r;
}
