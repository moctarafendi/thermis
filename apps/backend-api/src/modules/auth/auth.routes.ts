import { randomBytes } from "node:crypto";
import { Router, type Response } from "express";
import * as oidc from "openid-client";
import type { CurrentAdmin, Permission } from "@thermis/shared";
import type { AppContext } from "../../context.js";
import { newSessionToken, sha256 } from "../../http/middleware.js";
import { AppError } from "../../lib/errors.js";
import { audit } from "../../infrastructure/persistence/prisma-audit-log.js";
import { backchannelUrl } from "./backchannel.js";

/**
 * Administrator sign-in. The portal is itself an OAuth client of Hydra (dogfooding):
 * administrators authenticate through the same login/consent app and upstream
 * identity providers as any other user. The API acts as a confidential BFF: tokens
 * never reach the browser, only an opaque HttpOnly session cookie.
 */
export function authRouter(ctx: AppContext): Router {
  const r = Router();
  const redirectUri = `${ctx.env.PORTAL_ORIGIN}/api/auth/callback`;
  let config: { at: number; value: oidc.Configuration } | null = null;

  async function oidcConfig(): Promise<oidc.Configuration> {
    if (config && Date.now() - config.at < 5 * 60_000) return config.value;
    const meta = await ctx.hydra.discovery();
    // Browsers use the public issuer; this service may reach Hydra on a different
    // (cluster-internal) address. Back-channel endpoints are rewritten to HYDRA_PUBLIC_URL
    // (dropping the issuer's public path prefix, e.g. /oidc) while the issuer used for
    // ID token validation stays unchanged.
    const backchannel = (u: string) => backchannelUrl(u, meta.issuer, ctx.env.HYDRA_PUBLIC_URL);
    const value = new oidc.Configuration(
      { ...(meta as unknown as oidc.ServerMetadata), token_endpoint: backchannel(meta.token_endpoint), jwks_uri: backchannel(meta.jwks_uri) },
      ctx.env.ADMIN_PORTAL_CLIENT_ID,
      undefined,
      oidc.ClientSecretBasic(ctx.env.ADMIN_PORTAL_CLIENT_SECRET),
    );
    if (ctx.env.NODE_ENV !== "production") oidc.allowInsecureRequests(value);
    config = { at: Date.now(), value };
    return value;
  }

  const safeReturnTo = (v: unknown) =>
    typeof v === "string" && /^\/(?!\/)[A-Za-z0-9\-._~/?=&%]*$/.test(v) && !v.startsWith("/api/") ? v : "/";

  const cookieOpts = {
    httpOnly: true,
    secure: ctx.env.COOKIE_SECURE,
    sameSite: "lax" as const,
    path: "/",
  };

  r.get("/login", async (req, res) => {
    const cfg = await oidcConfig();
    const state = randomBytes(24).toString("base64url");
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const nonce = oidc.randomNonce();
    await ctx.db.adminLoginTransaction.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    await ctx.db.adminLoginTransaction.create({
      data: { id: state, codeVerifier, nonce, returnTo: safeReturnTo(req.query.returnTo), expiresAt: new Date(Date.now() + 10 * 60_000) },
    });
    const url = oidc.buildAuthorizationUrl(cfg, {
      redirect_uri: redirectUri,
      scope: "openid profile email",
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: "S256",
    });
    res.redirect(302, url.href);
  });

  r.get("/callback", async (req, res) => {
    const fail = (reason: string) => res.redirect(302, `/login?error=${encodeURIComponent(reason)}`);
    const state = typeof req.query.state === "string" ? req.query.state : "";
    if (typeof req.query.error === "string") return fail(req.query.error === "access_denied" ? "access_denied" : "login_failed");
    const tx = state ? await ctx.db.adminLoginTransaction.findUnique({ where: { id: state } }) : null;
    if (!tx || tx.expiresAt < new Date()) return fail("expired");
    await ctx.db.adminLoginTransaction.delete({ where: { id: state } });

    let claims: oidc.IDToken;
    try {
      const cfg = await oidcConfig();
      const current = new URL(req.originalUrl, ctx.env.PORTAL_ORIGIN.replace(/\/$/, ""));
      current.pathname = "/api/auth/callback";
      const tokens = await oidc.authorizationCodeGrant(cfg, current, {
        pkceCodeVerifier: tx.codeVerifier,
        expectedState: state,
        expectedNonce: tx.nonce,
        idTokenExpected: true,
      });
      claims = tokens.claims()!;
    } catch (err) {
      ctx.logger.warn({ err: (err as Error).message }, "admin login code exchange failed");
      return fail("login_failed");
    }

    const subject = claims.sub;
    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : null;
    const emailVerified = claims.email_verified === true;
    let admin = await ctx.db.administrator.findUnique({ where: { subject } });
    if (!admin && email && emailVerified) {
      const invited = await ctx.db.administrator.findUnique({ where: { email } });
      if (invited && !invited.subject && invited.status !== "SUSPENDED") {
        admin = await ctx.db.administrator.update({ where: { id: invited.id }, data: { subject, status: "ACTIVE" } });
      }
    }
    const actor = { type: "ADMIN" as const, id: admin?.id ?? null, email: admin?.email ?? email, ipAddress: req.ip ?? null, userAgent: req.header("user-agent") ?? null, requestId: String(req.id) };
    if (!admin || admin.status !== "ACTIVE") {
      await audit(ctx.db, actor, {
        action: "admin.login",
        targetType: "administrator",
        targetId: admin?.id ?? null,
        targetName: email,
        outcome: "FAILURE",
        details: { reason: admin ? `status ${admin.status}` : "not an administrator", subject },
      });
      return fail("not_authorized");
    }

    const token = newSessionToken();
    await ctx.db.adminSession.create({
      data: {
        tokenHash: sha256(token),
        administratorId: admin.id,
        hydraSid: typeof claims.sid === "string" ? claims.sid : null,
        ipAddress: req.ip ?? null,
        userAgent: req.header("user-agent")?.slice(0, 300) ?? null,
        expiresAt: new Date(Date.now() + ctx.env.SESSION_TTL_MINUTES * 60_000),
      },
    });
    await ctx.db.administrator.update({ where: { id: admin.id }, data: { lastLoginAt: new Date() } });
    await audit(ctx.db, actor, { action: "admin.login", targetType: "administrator", targetId: admin.id, targetName: admin.email });
    res.cookie(ctx.env.SESSION_COOKIE_NAME, token, { ...cookieOpts, maxAge: ctx.env.SESSION_TTL_MINUTES * 60_000 });
    res.redirect(302, tx.returnTo);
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
    if (req.admin) {
      await ctx.db.adminSession.update({ where: { id: req.admin.sessionId }, data: { revokedAt: new Date() } });
      await audit(ctx.db, { type: "ADMIN", id: req.admin.id, email: req.admin.email, ipAddress: req.ip ?? null, requestId: String(req.id) }, {
        action: "admin.logout",
        targetType: "administrator",
        targetId: req.admin.id,
        targetName: req.admin.email,
      });
    }
    res.clearCookie(ctx.env.SESSION_COOKIE_NAME, cookieOpts);
    const meta = await ctx.hydra.discovery();
    // End the Hydra (SSO) session too; Hydra hands off to the login app's logout page.
    res.json({ logoutUrl: meta.end_session_endpoint });
  });

  return r;
}
