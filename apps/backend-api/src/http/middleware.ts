import { requestIdMiddleware } from "@thermis/server-kit";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { Permission, RoleKey } from "@thermis/shared";
import type { ZodType } from "zod";
import type { Actor, AppContext } from "../context.js";
import { AppError } from "../lib/errors.js";

export interface AuthenticatedAdmin {
  id: string;
  email: string;
  displayName: string;
  roles: RoleKey[];
  permissions: Set<Permission>;
  sessionId: string;
  csrfToken: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      admin?: AuthenticatedAdmin;
    }
  }
}

export const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
export const newSessionToken = () => randomBytes(32).toString("base64url");
/** CSRF token bound to the (secret) session token; unforgeable without the cookie. */
export const csrfTokenFor = (sessionToken: string) => createHash("sha256").update(`thermis-csrf:${sessionToken}`).digest("base64url");

/**
 * X-Request-Id: taken from the caller (the portal, the login app, the gateway) or created; returned,
 * logged, and sent on to Hydra with every admin call (server-kit request context).
 */
export function requestId(): RequestHandler {
  const middleware = requestIdMiddleware();
  return (req, res, next) => middleware(req, res, next);
}

export function actorOf(req: Request): Actor {
  return {
    type: "ADMIN",
    id: req.admin?.id ?? null,
    email: req.admin?.email ?? null,
    ipAddress: req.ip ?? null,
    userAgent: req.header("user-agent") ?? null,
    requestId: String(req.id),
  };
}

/** Resolves the admin session from the HttpOnly cookie. Does not reject anonymous requests. */
export function sessionLoader(ctx: AppContext): RequestHandler {
  const idleMs = ctx.env.SESSION_IDLE_MINUTES * 60_000;
  return async (req, _res, next) => {
    const token = req.cookies?.[ctx.env.SESSION_COOKIE_NAME] as string | undefined;
    if (!token || token.length > 200) return next();
    const session = await ctx.db.adminSession.findUnique({
      where: { tokenHash: sha256(token) },
      include: {
        administrator: { include: { roles: { include: { role: { include: { permissions: { include: { permission: true } } } } } } } },
      },
    });
    const now = Date.now();
    if (
      !session ||
      session.revokedAt ||
      session.expiresAt.getTime() < now ||
      session.lastSeenAt.getTime() < now - idleMs ||
      session.administrator.status !== "ACTIVE"
    ) {
      return next();
    }
    if (now - session.lastSeenAt.getTime() > 60_000) {
      await ctx.db.adminSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } });
    }
    const admin = session.administrator;
    req.admin = {
      id: admin.id,
      email: admin.email,
      displayName: admin.displayName,
      roles: admin.roles.map((r) => r.role.key as RoleKey),
      permissions: new Set(admin.roles.flatMap((r) => r.role.permissions.map((p) => p.permission.key as Permission))),
      sessionId: session.id,
      csrfToken: csrfTokenFor(token),
    };
    next();
  };
}

export const requireAdmin: RequestHandler = (req, _res, next) => {
  if (!req.admin) throw AppError.unauthenticated();
  next();
};

export function requirePermission(...perms: Permission[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.admin) throw AppError.unauthenticated();
    const missing = perms.filter((p) => !req.admin!.permissions.has(p));
    if (missing.length) throw AppError.forbidden(`Missing permission: ${missing.join(", ")}`);
    next();
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence for cookie-authenticated state-changing requests:
 *   1. Origin / Sec-Fetch-Site must be the portal's own origin, and
 *   2. X-CSRF-Token must match the token derived from the session cookie.
 * SameSite=Lax cookies are a third layer.
 */
export function csrfProtection(ctx: AppContext): RequestHandler {
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const origin = req.header("origin");
    if (origin && origin !== ctx.env.PORTAL_ORIGIN) throw new AppError(403, "CSRF_FAILED", "Cross-origin request rejected");
    const site = req.header("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") throw new AppError(403, "CSRF_FAILED", "Cross-site request rejected");
    if (!req.admin) return next(); // anonymous mutations are rejected by requireAdmin
    const sent = req.header("x-csrf-token") ?? "";
    const expected = req.admin.csrfToken;
    const ok = sent.length === expected.length && timingSafeEqual(Buffer.from(sent), Buffer.from(expected));
    if (!ok) throw new AppError(403, "CSRF_FAILED", "Missing or invalid CSRF token");
    next();
  };
}

export function parse<T extends ZodType>(schema: T, value: unknown): ReturnType<T["parse"]> {
  const r = schema.safeParse(value);
  if (!r.success) throw AppError.fromZod(r.error);
  return r.data as ReturnType<T["parse"]>;
}

export const uuidParam = (req: Request, name = "id"): string => {
  const v = String(req.params[name] ?? "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw AppError.notFound("Resource");
  return v;
};

export function errorHandler(ctx: AppContext) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      if (err.status >= 500) ctx.logger.error({ err, requestId: String(req.id) }, err.message);
      res.status(err.status).json({
        error: { code: err.code, message: err.message, requestId: String(req.id), ...(err.details ? { details: err.details } : {}) },
      });
      return;
    }
    const e = err as { type?: string; status?: number };
    if (e?.type === "entity.parse.failed" || e?.type === "entity.too.large") {
      res
        .status(e.status ?? 400)
        .json({ error: { code: "BAD_REQUEST", message: "Malformed or oversized request body", requestId: String(req.id) } });
      return;
    }
    ctx.logger.error({ err, requestId: String(req.id) }, "unhandled error");
    res.status(500).json({ error: { code: "INTERNAL", message: "An unexpected error occurred", requestId: String(req.id) } });
  };
}
