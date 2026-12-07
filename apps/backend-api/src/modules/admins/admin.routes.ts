import { Router } from "express";
import { administratorInputSchema, administratorUpdateSchema, localAccountInputSchema, ROLE_DEFINITIONS } from "@thermis/shared";
import { z } from "zod";
import type { AppContext } from "../../context.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";
import { AppError } from "../../lib/errors.js";
import { Prisma } from "../../lib/prisma.js";
import { hashPassword } from "../../security/password.js";
import { audit } from "../../infrastructure/persistence/prisma-audit-log.js";

export function adminRouter(ctx: AppContext): Router {
  const r = Router();

  r.get("/roles", requirePermission("administrators:read"), (_req, res) => {
    res.json(Object.entries(ROLE_DEFINITIONS).map(([key, d]) => ({ key, ...d })));
  });

  r.get("/", requirePermission("administrators:read"), async (_req, res) => {
    const rows = await ctx.db.administrator.findMany({ include: { roles: { include: { role: true } } }, orderBy: { email: "asc" } });
    res.json(rows.map((a) => ({ id: a.id, email: a.email, displayName: a.displayName, status: a.status, roles: a.roles.map((x) => x.role.key), linked: !!a.subject, lastLoginAt: a.lastLoginAt, createdAt: a.createdAt })));
  });

  /** Invite: the administrator is linked on first sign-in with a verified e-mail. */
  r.post("/", requirePermission("administrators:manage"), async (req, res) => {
    const input = parse(administratorInputSchema, req.body);
    const roles = await ctx.db.role.findMany({ where: { key: { in: input.roles } } });
    try {
      const admin = await ctx.db.$transaction(async (tx) => {
        const a = await tx.administrator.create({ data: { email: input.email, displayName: input.displayName, status: "INVITED", roles: { create: roles.map((role) => ({ roleId: role.id })) } } });
        await audit(tx, actorOf(req), { action: "administrator.invited", targetType: "administrator", targetId: a.id, targetName: a.email, details: { roles: input.roles } });
        return a;
      });
      res.status(201).json(admin);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw AppError.conflict("An administrator with this e-mail already exists");
      throw err;
    }
  });

  r.put("/:id", requirePermission("administrators:manage"), async (req, res) => {
    const id = uuidParam(req);
    const input = parse(administratorUpdateSchema, req.body);
    if (id === req.admin!.id && (input.status === "SUSPENDED" || (input.roles && !input.roles.includes("SUPER_ADMIN") && req.admin!.roles.includes("SUPER_ADMIN")))) {
      throw AppError.conflict("You cannot suspend yourself or remove your own Super Administrator role");
    }
    const existing = await ctx.db.administrator.findUnique({ where: { id }, include: { roles: { include: { role: true } } } });
    if (!existing) throw AppError.notFound("Administrator");
    await ctx.db.$transaction(async (tx) => {
      await tx.administrator.update({ where: { id }, data: { ...(input.displayName ? { displayName: input.displayName } : {}), ...(input.status ? { status: input.status } : {}) } });
      if (input.roles) {
        const roles = await tx.role.findMany({ where: { key: { in: input.roles } } });
        await tx.administratorRole.deleteMany({ where: { administratorId: id } });
        await tx.administratorRole.createMany({ data: roles.map((role) => ({ administratorId: id, roleId: role.id })) });
      }
      if (input.status === "SUSPENDED") await tx.adminSession.updateMany({ where: { administratorId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      await audit(tx, actorOf(req), {
        action: "administrator.updated",
        targetType: "administrator",
        targetId: id,
        targetName: existing.email,
        details: { roles: { from: existing.roles.map((x) => x.role.key), to: input.roles }, status: { from: existing.status, to: input.status } },
      });
    });
    res.json({ ok: true });
  });

  r.delete("/:id", requirePermission("administrators:manage"), async (req, res) => {
    const id = uuidParam(req);
    if (id === req.admin!.id) throw AppError.conflict("You cannot delete yourself");
    const a = await ctx.db.administrator.findUnique({ where: { id } });
    if (!a) throw AppError.notFound("Administrator");
    await ctx.db.$transaction(async (tx) => {
      await tx.administrator.delete({ where: { id } });
      await audit(tx, actorOf(req), { action: "administrator.deleted", targetType: "administrator", targetId: id, targetName: a.email });
    });
    res.status(204).end();
  });

  // ─────────── built-in local identity accounts ───────────

  r.get("/local-accounts", requirePermission("identity-providers:read"), async (_req, res) => {
    const rows = await ctx.db.localAccount.findMany({ orderBy: { email: "asc" } });
    res.json(rows.map(({ passwordHash: _h, ...a }) => ({ ...a, locked: !!a.lockedUntil && a.lockedUntil > new Date() })));
  });

  r.post("/local-accounts", requirePermission("identity-providers:write"), async (req, res) => {
    const input = parse(localAccountInputSchema, req.body);
    try {
      const acc = await ctx.db.localAccount.create({ data: { email: input.email, displayName: input.displayName, passwordHash: await hashPassword(input.password) } });
      await audit(ctx.db, actorOf(req), { action: "local_account.created", targetType: "local_account", targetId: acc.id, targetName: acc.email });
      res.status(201).json({ id: acc.id, email: acc.email, displayName: acc.displayName });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw AppError.conflict("An account with this e-mail already exists");
      throw err;
    }
  });

  r.post("/local-accounts/:id/reset-password", requirePermission("identity-providers:write"), async (req, res) => {
    const id = uuidParam(req);
    const { password } = parse(localAccountInputSchema.pick({ password: true }), req.body);
    const acc = await ctx.db.localAccount.update({ where: { id }, data: { passwordHash: await hashPassword(password), passwordChangedAt: new Date(), failedAttempts: 0, lockedUntil: null } }).catch(() => null);
    if (!acc) throw AppError.notFound("Local account");
    await audit(ctx.db, actorOf(req), { action: "local_account.password_reset", targetType: "local_account", targetId: id, targetName: acc.email });
    res.json({ ok: true });
  });

  r.post("/local-accounts/:id/status", requirePermission("identity-providers:write"), async (req, res) => {
    const id = uuidParam(req);
    const { status } = parse(z.object({ status: z.enum(["ACTIVE", "DISABLED"]) }), req.body);
    const acc = await ctx.db.localAccount.update({ where: { id }, data: { status, failedAttempts: 0, lockedUntil: null } }).catch(() => null);
    if (!acc) throw AppError.notFound("Local account");
    await audit(ctx.db, actorOf(req), { action: `local_account.${status === "ACTIVE" ? "enabled" : "disabled"}`, targetType: "local_account", targetId: id, targetName: acc.email });
    res.json({ ok: true });
  });

  return r;
}
