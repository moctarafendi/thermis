import cookieParser from "cookie-parser";
import express, { Router, type Express } from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import { httpMetrics } from "@thermis/server-kit";
import { limitStore, type AppContext } from "./context.js";
import { csrfProtection, errorHandler, requestId, requireAdmin, sessionLoader } from "./http/middleware.js";
import { AppError } from "./lib/errors.js";
import { applicationsController } from "./api/controllers/applications.controller.js";
import { apiResourcesController, scopesController, tokenPoliciesController } from "./api/controllers/catalog.controller.js";
import { auditLogsController } from "./api/controllers/audit-logs.controller.js";
import { reconciliationController } from "./api/controllers/reconciliation.controller.js";
import { administratorsController } from "./api/controllers/administrators.controller.js";
import { internalController } from "./api/controllers/internal.controller.js";
import { authController } from "./api/controllers/auth.controller.js";
import { dashboardController } from "./api/controllers/dashboard.controller.js";
import { securityController } from "./api/controllers/security.controller.js";
import {
  createAdminSignInService,
  createAdministratorServices,
  createApplicationServices,
  createAuditLogQueryService,
  createCatalogServices,
  createDashboardQueryService,
  createEmailDomainService,
  createIdentityProviderServices,
  createInternalServices,
  createReconciliationService,
  createSecurityServices,
} from "./composition-root.js";
import { emailDomainsController } from "./api/controllers/email-domains.controller.js";
import { identityProvidersController } from "./api/controllers/identity-providers.controller.js";

/** Compact access-log entries: no headers, no bodies, no query strings (may carry codes). */
const httpSerializers = {
  req: (req: { id: unknown; method: string; url: string }) => ({ id: req.id, method: req.method, path: req.url.split("?")[0] }),
  res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
};

function healthRouter(ctx: AppContext): Router {
  const r = Router();
  r.get("/live", (_req, res) => res.json({ status: "ok" }));
  r.get("/ready", async (_req, res) => {
    const [db, hydra] = await Promise.all([ctx.db.$queryRaw`SELECT 1`.then(() => true).catch(() => false), ctx.hydra.isReady()]);
    res.status(db && hydra ? 200 : 503).json({ status: db && hydra ? "ok" : "degraded", checks: { database: db, hydra } });
  });
  return r;
}

/** Public management API (reached by browsers only through the portal's /api proxy). */
export function createApiApp(ctx: AppContext): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", ctx.env.TRUST_PROXY);
  app.use(requestId());
  if (ctx.metrics) app.use(httpMetrics(ctx.metrics));
  app.use(
    pinoHttp({
      logger: ctx.logger,
      genReqId: (req) => (req as express.Request).id,
      serializers: httpSerializers,
      autoLogging: { ignore: (req) => req.url?.startsWith("/health") ?? false },
    }),
  );
  app.use(
    helmet({
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: "same-origin" },
    }),
  );
  // No CORS headers are emitted: the portal calls the API same-origin through its proxy.
  app.use(express.json({ limit: "256kb" }));
  app.use(cookieParser());
  app.use("/health", healthRouter(ctx));

  const api = Router();
  api.use(
    rateLimit({
      ...limitStore(ctx, "api"),
      windowMs: ctx.env.RATE_LIMIT_WINDOW_MS,
      limit: ctx.env.RATE_LIMIT_MAX,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
  );
  api.use((_req, res, next) => {
    res.setHeader("cache-control", "no-store");
    next();
  });
  api.use(sessionLoader(ctx));
  api.use(csrfProtection(ctx));
  const auth = authController(createAdminSignInService(ctx), {
    name: ctx.env.SESSION_COOKIE_NAME,
    secure: ctx.env.COOKIE_SECURE,
    ttlMs: ctx.env.SESSION_TTL_MINUTES * 60_000,
    portalOrigin: ctx.env.PORTAL_ORIGIN,
  });
  api.use(
    "/auth",
    rateLimit({
      ...limitStore(ctx, "admin-auth"),
      windowMs: ctx.env.ADMIN_AUTH_RATE_LIMIT_WINDOW_SECONDS * 1000,
      limit: ctx.env.ADMIN_AUTH_RATE_LIMIT_MAX,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
    auth,
  );
  api.use(requireAdmin);
  api.use("/dashboard", dashboardController(createDashboardQueryService(ctx)));
  api.use("/applications", applicationsController(createApplicationServices(ctx)));
  api.use(
    "/identity-providers",
    identityProvidersController(createIdentityProviderServices(ctx), ctx.logger, limitStore(ctx, "provider-outbound"), {
      limit: ctx.env.PROVIDER_CHECK_RATE_LIMIT_MAX,
      windowMs: ctx.env.PROVIDER_CHECK_RATE_LIMIT_WINDOW_SECONDS * 1000,
    }),
  );
  api.use("/email-domains", emailDomainsController(createEmailDomainService(ctx)));
  const catalog = createCatalogServices(ctx);
  api.use("/scopes", scopesController(catalog.scopes));
  api.use("/api-resources", apiResourcesController(catalog.apiResources));
  api.use("/token-policies", tokenPoliciesController(catalog.tokenPolicies));
  api.use(
    "/security",
    securityController(createSecurityServices(ctx), limitStore(ctx, "security"), {
      limit: ctx.env.SENSITIVE_RATE_LIMIT_MAX,
      windowMs: ctx.env.SENSITIVE_RATE_LIMIT_WINDOW_SECONDS * 1000,
    }),
  );
  api.use("/audit-logs", auditLogsController(createAuditLogQueryService(ctx)));
  const admins = createAdministratorServices(ctx);
  api.use("/administrators", administratorsController(admins.administrators, admins.localAccounts, admins.localMfa));
  api.use("/reconciliation", reconciliationController(createReconciliationService(ctx)));
  api.use(() => {
    throw AppError.notFound("Endpoint");
  });
  app.use("/api", api);
  app.use(errorHandler(ctx));
  return app;
}

/** Private API for the login/consent app and the Hydra token hook. */
export function createInternalApp(ctx: AppContext): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestId());
  if (ctx.metrics) app.use(httpMetrics(ctx.metrics));
  app.use(
    pinoHttp({
      logger: ctx.logger.child({ listener: "internal" }),
      genReqId: (req) => (req as express.Request).id,
      serializers: httpSerializers,
      autoLogging: { ignore: (req) => req.url?.startsWith("/health") ?? false },
    }),
  );
  app.use(express.json({ limit: "512kb" }));
  app.use("/health", healthRouter(ctx));
  app.use(
    "/internal",
    internalController(
      createInternalServices(ctx),
      { serviceToken: ctx.env.INTERNAL_SERVICE_TOKEN, tokenHookKey: ctx.env.TOKEN_HOOK_KEY },
      ctx.logger,
    ),
  );
  app.use(errorHandler(ctx));
  return app;
}
