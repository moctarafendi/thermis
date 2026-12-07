import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { introspectSchema, revokeSubjectSessionsSchema, rotateKeySchema } from "@thermis/shared";
import { z } from "zod";
import type { AppContext } from "../../context.js";
import { actorOf, parse, requirePermission } from "../../http/middleware.js";
import { AppError } from "../../lib/errors.js";
import { audit } from "../../infrastructure/persistence/prisma-audit-log.js";

const KEY_SETS = ["hydra.openid.id-token", "hydra.jwt.access-token"] as const;

/**
 * Token, key and session operations. Everything here maps 1:1 to a native Hydra Admin
 * API capability; Thermis adds RBAC, auditing and private-key filtering.
 */
export function securityRouter(ctx: AppContext): Router {
  const r = Router();
  const sensitive = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false, keyGenerator: (req) => req.admin?.id ?? ipKeyGenerator(req.ip ?? "") });

  r.get("/keys", requirePermission("tokens:read"), async (_req, res) => {
    const [sets, published] = await Promise.all([
      Promise.all(KEY_SETS.map(async (set) => ({ set, keys: await ctx.hydra.getKeySet(set) }))),
      ctx.hydra.publicJwks(),
    ]);
    const discovery = await ctx.hydra.discovery();
    res.json({ sets, published, jwksUri: discovery.jwks_uri });
  });

  r.post("/keys/rotate", requirePermission("tokens:manage"), sensitive, async (req, res) => {
    const { set, alg } = parse(rotateKeySchema, req.body);
    const keys = await ctx.hydra.createKey(set, alg);
    await audit(ctx.db, actorOf(req), { action: "signing_key.rotated", targetType: "key_set", targetId: set, targetName: set, details: { alg, kids: keys.map((k) => k.kid) } });
    res.json({ set, keys });
  });

  r.post("/introspect", requirePermission("tokens:manage"), sensitive, async (req, res) => {
    const { token, scope } = parse(introspectSchema, req.body);
    const result = await ctx.hydra.introspect(token, scope);
    await audit(ctx.db, actorOf(req), {
      action: "token.introspected",
      targetType: "token",
      targetId: result.client_id ?? null,
      details: { active: result.active, clientId: result.client_id, tokenUse: result.token_use },
    });
    res.setHeader("cache-control", "no-store");
    res.json(result);
  });

  r.post("/clients/:clientId/revoke-tokens", requirePermission("tokens:manage"), sensitive, async (req, res) => {
    const clientId = parse(z.string().min(1).max(200), req.params.clientId);
    const oc = await ctx.db.oAuthClient.findUnique({ where: { hydraClientId: clientId }, include: { application: true } });
    if (!oc) throw AppError.notFound("OAuth client");
    await ctx.hydra.deleteClientTokens(clientId);
    await audit(ctx.db, actorOf(req), { action: "token.revoked", targetType: "application", targetId: oc.applicationId, targetName: oc.application.name, details: { clientId, scope: "all access tokens of client" } });
    res.json({ ok: true });
  });

  r.get("/sessions", requirePermission("tokens:read"), async (req, res) => {
    const subject = parse(z.string().trim().min(1).max(200), req.query.subject);
    const sessions = await ctx.hydra.listConsentSessions(subject);
    const identity = /^[0-9a-f-]{36}$/i.test(subject)
      ? await ctx.db.federatedIdentity.findUnique({ where: { id: subject }, include: { provider: { select: { name: true, type: true } } } })
      : null;
    res.json({
      subject,
      identity: identity ? { email: identity.email, displayName: identity.displayName, provider: identity.provider.name, lastLoginAt: identity.lastLoginAt } : null,
      sessions: sessions.map((s) => ({
        clientId: s.consent_request?.client?.client_id ?? null,
        clientName: s.consent_request?.client?.client_name ?? null,
        grantedScopes: s.grant_scope ?? [],
        grantedAudience: s.grant_access_token_audience ?? [],
        remember: s.remember ?? false,
        rememberFor: s.remember_for ?? 0,
        handledAt: s.handled_at ?? null,
      })),
    });
  });

  r.get("/identities", requirePermission("tokens:read"), async (req, res) => {
    const q = parse(z.string().trim().max(200).optional(), req.query.q);
    const rows = await ctx.db.federatedIdentity.findMany({
      where: q ? { OR: [{ email: { contains: q, mode: "insensitive" } }, { displayName: { contains: q, mode: "insensitive" } }, ...(/^[0-9a-f-]{36}$/i.test(q) ? [{ id: q }] : [])] } : {},
      include: { provider: { select: { name: true, type: true } } },
      orderBy: { lastLoginAt: "desc" },
      take: 50,
    });
    res.json(rows.map((r) => ({ subject: r.id, email: r.email, displayName: r.displayName, provider: r.provider.name, providerType: r.provider.type, lastLoginAt: r.lastLoginAt })));
  });

  r.post("/sessions/revoke", requirePermission("tokens:manage"), sensitive, async (req, res) => {
    const { subject, clientId, revokeLoginSessions } = parse(revokeSubjectSessionsSchema, req.body);
    await ctx.hydra.revokeConsentSessions(clientId ? { subject, client: clientId } : { subject, all: true });
    if (revokeLoginSessions) await ctx.hydra.revokeLoginSessions({ subject });
    await audit(ctx.db, actorOf(req), { action: "session.revoked", targetType: "subject", targetId: subject, details: { clientId: clientId ?? "all", revokeLoginSessions } });
    res.json({ ok: true });
  });

  return r;
}
