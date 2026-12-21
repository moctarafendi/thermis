import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import cookieParser from "cookie-parser";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type { OAuth2Api } from "@ory/hydra-client-fetch";
import type { Logger } from "pino";
import { pinoHttp } from "pino-http";
import { httpMetrics, requestIdMiddleware, type MetricsRegistry, type RateLimitStores } from "@thermis/server-kit";
import type { AuthEnv } from "./env.js";
import type { ManagementApi } from "./application/ports.js";
import { createFlowKit } from "./api/flow-kit.js";
import { accountRouter } from "./api/routes/account.routes.js";
import { consentRoutes } from "./api/routes/consent.routes.js";
import { federationRoutes } from "./api/routes/federation.routes.js";
import { loginRoutes } from "./api/routes/login.routes.js";
import { mfaRoutes } from "./api/routes/mfa.routes.js";
import { logoutRoutes } from "./api/routes/logout.routes.js";
import { html, layout } from "./api/views.js";

const here = dirname(fileURLToPath(import.meta.url));

export function createAuthApp(deps: {
  env: AuthEnv;
  hydra: OAuth2Api;
  api: ManagementApi;
  logger: Logger;
  metrics?: MetricsRegistry;
  rateLimits?: RateLimitStores;
}): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", deps.env.TRUST_PROXY);
  // X-Request-Id: from the caller or new; returned, logged, and sent to Hydra and the internal API.
  app.use(requestIdMiddleware());
  if (deps.metrics) app.use(httpMetrics(deps.metrics));
  app.use(
    pinoHttp({
      logger: deps.logger,
      genReqId: (req) => (req as unknown as { id: string }).id,
      // Never log query strings: they carry login/consent challenges and authorization codes.
      serializers: {
        req: (req: { method: string; url: string }) => ({ method: req.method, path: req.url.split("?")[0] }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      autoLogging: { ignore: (req) => req.url?.startsWith("/static") || req.url?.startsWith("/health") || false },
    }),
  );
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'none'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", "https:", "data:"],
          frameAncestors: ["'none'"],
          // Form posts legitimately redirect to Hydra, upstream IdPs and client redirect URIs.
          formAction: null,
          upgradeInsecureRequests: deps.env.secureCookies ? [] : null,
        },
      },
      referrerPolicy: { policy: "no-referrer" },
    }),
  );
  app.use((_req, res, next) => {
    res.setHeader("cache-control", "no-store");
    next();
  });
  app.use("/static", express.static(join(here, "..", "public"), { maxAge: "1h", index: false }));
  app.use(express.urlencoded({ extended: false, limit: "16kb" }));
  app.use(cookieParser());
  app.get("/health/live", (_req, res) => res.json({ status: "ok" }));
  // Duende-compatible /api/PasswordHistory and /Account/* (routed here from the issuer host).
  app.use(accountRouter(deps));
  const kit = createFlowKit(deps);
  app.use(loginRoutes(deps, kit));
  app.use(mfaRoutes(deps, kit));
  app.use(federationRoutes(deps, kit));
  app.use(consentRoutes(deps, kit));
  app.use(logoutRoutes(deps, kit));
  app.use((_req, res) =>
    res
      .status(404)
      .type("html")
      .send(layout("Not found", html`<h1>Page not found</h1>`, { basePath: deps.env.basePath })),
  );
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    deps.logger.error({ err }, "unhandled error in login app");
    res
      .status(500)
      .type("html")
      .send(
        layout(
          "Error",
          html`<h1>Something went wrong</h1>
            <p class="muted">The sign-in service could not complete your request. Return to the application and try again.</p>`,
          { basePath: deps.env.basePath },
        ),
      );
  });
  return app;
}
