// HTTP endpoints for /api/auth: administrator sign-in (BFF), current administrator, logout.
// Owns the session cookie; the sign-in logic lives in application/auth.
import { Router, type Response } from "express";
import type { CurrentAdmin, LogoutDto, Permission } from "@thermis/shared";
import type { AdminSignInService } from "../../application/auth/admin-sign-in.service.js";
import { AppError } from "../../lib/errors.js";

export interface SessionCookieOptions {
  name: string;
  secure: boolean;
  ttlMs: number;
  /** PORTAL_ORIGIN: the callback URL Hydra redirected to is rebuilt on it. */
  portalOrigin: string;
}

export function authController(svc: AdminSignInService, cookie: SessionCookieOptions): Router {
  const r = Router();
  const cookieOpts = { httpOnly: true, secure: cookie.secure, sameSite: "lax" as const, path: "/" };

  r.get("/login", async (req, res) => res.redirect(302, await svc.startLogin(req.query.returnTo)));

  r.get("/callback", async (req, res) => {
    // Rebuilt on the public portal origin: behind proxies the request URL differs from what Hydra used.
    const current = new URL(req.originalUrl, cookie.portalOrigin.replace(/\/$/, ""));
    current.pathname = "/api/auth/callback";
    const result = await svc.completeLogin(req.query, current, {
      ipAddress: req.ip ?? null,
      userAgent: req.header("user-agent") ?? null,
      requestId: String(req.id),
    });
    if (!result.ok) return res.redirect(302, `/login?error=${encodeURIComponent(result.reason)}`);
    res.cookie(cookie.name, result.sessionToken, { ...cookieOpts, maxAge: cookie.ttlMs });
    res.redirect(302, result.returnTo);
  });

  r.get("/me", (req, res: Response<CurrentAdmin>) => {
    if (!req.admin) throw AppError.unauthenticated();
    res.setHeader("cache-control", "no-store");
    res.json({
      id: req.admin.id,
      email: req.admin.email,
      displayName: req.admin.displayName,
      roles: req.admin.roles,
      permissions: [...req.admin.permissions] as Permission[],
      csrfToken: req.admin.csrfToken,
    });
  });

  r.post("/logout", async (req, res) => {
    const session = req.admin ? { sessionId: req.admin.sessionId, adminId: req.admin.id, email: req.admin.email } : null;
    const logoutUrl = await svc.logout(session, { ipAddress: req.ip ?? null, requestId: String(req.id) });
    res.clearCookie(cookie.name, cookieOpts);
    // End the Hydra (SSO) session too; Hydra hands off to the login app's logout page.
    res.json({ logoutUrl } satisfies LogoutDto);
  });

  return r;
}
