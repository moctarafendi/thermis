import { Router } from "express";
import { auditQuerySchema, type AuditLogDto, type Paginated } from "@thermis/shared";
import type { AppContext } from "../../context.js";
import { parse, requirePermission } from "../../http/middleware.js";
import type { Prisma } from "../../lib/prisma.js";

export function auditRouter(ctx: AppContext): Router {
  const r = Router();
  r.get("/", requirePermission("audit:read"), async (req, res) => {
    const q = parse(auditQuerySchema, req.query);
    const where: Prisma.AuditLogWhereInput = {
      ...(q.action ? { action: q.action } : {}),
      ...(q.targetType ? { targetType: q.targetType } : {}),
      ...(q.targetId ? { targetId: q.targetId } : {}),
      ...(q.actorId ? { actorId: q.actorId } : {}),
      ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } } : {}),
      ...(q.q
        ? { OR: [{ actorEmail: { contains: q.q, mode: "insensitive" } }, { targetName: { contains: q.q, mode: "insensitive" } }, { action: { contains: q.q, mode: "insensitive" } }] }
        : {}),
    };
    const [total, rows] = await ctx.db.$transaction([
      ctx.db.auditLog.count({ where }),
      ctx.db.auditLog.findMany({ where, orderBy: { createdAt: "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    ]);
    const body: Paginated<AuditLogDto> = {
      total,
      page: q.page,
      pageSize: q.pageSize,
      items: rows.map((a) => ({ ...a, createdAt: a.createdAt.toISOString() })),
    };
    res.json(body);
  });
  r.get("/actions", requirePermission("audit:read"), async (_req, res) => {
    const rows = await ctx.db.auditLog.findMany({ distinct: ["action"], select: { action: true }, orderBy: { action: "asc" } });
    res.json(rows.map((r) => r.action));
  });
  return r;
}
