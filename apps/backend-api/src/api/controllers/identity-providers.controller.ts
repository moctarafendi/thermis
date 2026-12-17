// HTTP endpoints for /api/identity-providers (≈ IdentityProvidersController).
// Only HTTP concerns here; business logic is in src/application/identity-providers.
import { Router } from "express";
import rateLimit, { type Options, ipKeyGenerator } from "express-rate-limit";
import type { Logger } from "pino";
import { discoveryRequestSchema, identityProviderInputSchema, identityProviderUpdateSchema } from "@thermis/shared";
import type { IdentityProviderServices } from "../../composition-root.js";
import { actorOf, parse, requirePermission, uuidParam } from "../../http/middleware.js";

export function identityProvidersController(
  { queries, commands, health }: IdentityProviderServices,
  logger: Logger,
  store: Partial<Options>,
  /** PROVIDER_CHECK_RATE_LIMIT_MAX / _WINDOW_SECONDS */
  outboundLimit: { limit: number; windowMs: number },
): Router {
  const r = Router();
  // Outbound network calls: throttle harder than ordinary API traffic.
  const outbound = rateLimit({
    ...store,
    ...outboundLimit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => req.admin?.id ?? ipKeyGenerator(req.ip ?? ""),
  });

  r.get("/", requirePermission("identity-providers:read"), async (_req, res) => res.json(await queries.list()));

  const requested = (what: string, req: { id?: unknown; admin?: { id?: string }; body?: Record<string, unknown> }) =>
    logger.info(
      { reqId: req.id, adminId: req.admin?.id, type: req.body?.type, name: req.body?.name, slug: req.body?.slug ?? null },
      `identity provider ${what} requested`,
    );

  r.post("/discover", requirePermission("identity-providers:write"), outbound, async (req, res) => {
    requested("discovery", req);
    res.json(await health.discover(parse(discoveryRequestSchema, req.body)));
  });

  r.post("/test", requirePermission("identity-providers:write"), outbound, async (req, res) => {
    requested("test (unsaved)", req);
    res.json(await health.testDraft(parse(identityProviderInputSchema, req.body)));
  });

  r.post("/", requirePermission("identity-providers:write"), outbound, async (req, res) => {
    res.status(201).json(await commands.create(parse(identityProviderInputSchema, req.body), actorOf(req)));
  });

  r.get("/:id", requirePermission("identity-providers:read"), async (req, res) => res.json(await queries.get(uuidParam(req))));

  r.put("/:id", requirePermission("identity-providers:write"), outbound, async (req, res) => {
    const { version, provider } = parse(identityProviderUpdateSchema, req.body);
    res.json(await commands.update(uuidParam(req), provider, version, actorOf(req)));
  });

  r.delete("/:id", requirePermission("identity-providers:write"), async (req, res) => {
    await commands.delete(uuidParam(req), actorOf(req));
    res.status(204).end();
  });

  r.post("/:id/test", requirePermission("identity-providers:read"), outbound, async (req, res) => {
    logger.info({ reqId: req.id, adminId: req.admin?.id, providerId: req.params.id }, "identity provider test (saved) requested");
    res.json(await health.test(uuidParam(req), actorOf(req)));
  });

  r.get("/:id/history", requirePermission("identity-providers:read"), async (req, res) => res.json(await queries.history(uuidParam(req))));

  return r;
}
