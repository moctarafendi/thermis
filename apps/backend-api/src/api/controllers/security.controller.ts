// HTTP endpoints for /api/security: signing keys, token introspection/revocation, user sessions.
// Changing operations share a stricter rate limit (30/min per administrator).
import { Router } from "express";
import rateLimit, { type Options, ipKeyGenerator } from "express-rate-limit";
import { introspectSchema, revokeSubjectSessionsSchema, rotateKeySchema } from "@thermis/shared";
import { z } from "zod";
import type { SessionService } from "../../application/security/session.service.js";
import type { SigningKeyService } from "../../application/security/signing-key.service.js";
import type { TokenService } from "../../application/security/token.service.js";
import { actorOf, parse, requirePermission } from "../../http/middleware.js";

export interface SecurityServices {
  keys: SigningKeyService;
  tokens: TokenService;
  sessions: SessionService;
}

export function securityController(
  { keys, tokens, sessions }: SecurityServices,
  store: Partial<Options>,
  /** SENSITIVE_RATE_LIMIT_MAX / _WINDOW_SECONDS */
  sensitiveLimit: { limit: number; windowMs: number },
): Router {
  const r = Router();
  const sensitive = rateLimit({
    ...store,
    ...sensitiveLimit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => req.admin?.id ?? ipKeyGenerator(req.ip ?? ""),
  });

  r.get("/keys", requirePermission("tokens:read"), async (_req, res) => res.json(await keys.list()));
  r.post("/keys/rotate", requirePermission("tokens:manage"), sensitive, async (req, res) => {
    const { set, alg } = parse(rotateKeySchema, req.body);
    res.json(await keys.rotate(set, alg, actorOf(req)));
  });

  r.post("/introspect", requirePermission("tokens:manage"), sensitive, async (req, res) => {
    const { token, scope } = parse(introspectSchema, req.body);
    const result = await tokens.introspect(token, scope, actorOf(req));
    res.setHeader("cache-control", "no-store");
    res.json(result);
  });
  r.post("/clients/:clientId/revoke-tokens", requirePermission("tokens:manage"), sensitive, async (req, res) => {
    await tokens.revokeClientTokens(parse(z.string().min(1).max(200), req.params.clientId), actorOf(req));
    res.json({ ok: true });
  });

  r.get("/sessions", requirePermission("tokens:read"), async (req, res) =>
    res.json(await sessions.forSubject(parse(z.string().trim().min(1).max(200), req.query.subject))),
  );
  r.get("/identities", requirePermission("tokens:read"), async (req, res) =>
    res.json(await sessions.searchIdentities(parse(z.string().trim().max(200).optional(), req.query.q))),
  );
  r.post("/sessions/revoke", requirePermission("tokens:manage"), sensitive, async (req, res) => {
    const { subject, clientId, revokeLoginSessions } = parse(revokeSubjectSessionsSchema, req.body);
    await sessions.revoke(subject, clientId, revokeLoginSessions, actorOf(req));
    res.json({ ok: true });
  });

  return r;
}
