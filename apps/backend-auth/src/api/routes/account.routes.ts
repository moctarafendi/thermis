import express, { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { EncryptJWT, jwtDecrypt } from "jose";
import type { OAuth2Api } from "@ory/hydra-client-fetch";
import type { Logger } from "pino";
import type { AuthEnv } from "../../env.js";
import { isGone } from "../../infrastructure/hydra-admin.js";
import type { ManagementApi } from "../../application/ports.js";
import { dotnetLocalIso, errorMessage, pickCaseInsensitive, problemDetails, queryValue, traceIdentifier } from "../duende-compat.js";
import { html, layout } from "../views.js";
import { limitStore } from "../flow-kit.js";
import type { RateLimitStores } from "@thermis/server-kit";

/**
 * Duende-compatible account endpoints, served at the paths the Duende host used (the reverse proxy
 * routes them here from the issuer host; Express matches paths case-insensitively like ASP.NET):
 *
 *   GET|POST /api/PasswordHistory            PasswordHistoryController (called by Azure AD B2C)
 *   GET      /Account/ChangePassword         Pages/Account/ChangePassword
 *   GET      /Account/CallbackChangePassword Pages/Account/CallbackChangePassword
 *
 * Requests and responses keep the Duende shape. Logic that needs the database runs in the
 * management API's internal listener.
 */

interface Deps {
  env: AuthEnv;
  hydra: OAuth2Api;
  api: ManagementApi;
  logger: Logger;
  rateLimits?: RateLimitStores;
}

const MAX_QUERY_VALUE = 2048;

/** Duende page text for every rejected /Account/ChangePassword request (HTTP 200, like Duende). */
const INVALID_CHANGE_PASSWORD = "Invalid url change password";

export function accountRouter(deps: Deps): Router {
  const { env, hydra, api, logger } = deps;
  const r = Router();
  const log = logger.child({ component: "duende-account" });
  const cookieKey = new Uint8Array(Buffer.from(env.COOKIE_SECRET, "base64"));
  const returnCookie = `${env.secureCookies ? "__Host-" : ""}thermis_change_pwd`;
  const cookieOptions = { httpOnly: true, secure: env.secureCookies, sameSite: "lax" as const, path: "/" };

  const page = (res: Response, status: number, title: string, heading: string, message = "") =>
    res
      .status(status)
      .type("html")
      .send(
        layout(
          title,
          html`<h1>${heading}</h1>
            ${message ? html`<p class="muted">${message}</p>` : ""}`,
          { basePath: env.basePath },
        ),
      );

  // ───────────────────────────── /api/PasswordHistory ─────────────────────────────

  const historyLimiter = rateLimit({
    ...limitStore(deps, "password-history"),
    windowMs: env.PASSWORD_HISTORY_RATE_LIMIT_WINDOW_SECONDS * 1000,
    limit: env.PASSWORD_HISTORY_RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
    handler: (_req, res) =>
      res
        .status(429)
        .json({ version: "1.0.0", status: 429, userMessage: "too many requests", code: "TOO_MANY_REQUESTS", requestId: traceIdentifier() }),
  });

  const jsonBody = express.json({ limit: "16kb" });
  /** [ApiController] + [FromBody]: JSON only (415 otherwise), malformed JSON is a 400 ProblemDetails. */
  const readJson = (req: Request, res: Response, next: NextFunction) => {
    if (!req.is("application/json")) return res.status(415).type("application/problem+json").json(problemDetails(415, traceIdentifier()));
    jsonBody(req, res, (err?: unknown) =>
      err ? res.status(400).type("application/problem+json").json(problemDetails(400, traceIdentifier())) : next(),
    );
  };

  // Duende's GET read the whole table and answered "Ok"; the answer is kept, the table read is not.
  r.get("/api/PasswordHistory", (req, res) => {
    if (req.accepts(["text/plain", "application/json"]) === "application/json") return res.json("Ok");
    res.type("text/plain").send("Ok");
  });

  r.post("/api/PasswordHistory", historyLimiter, readJson, async (req, res) => {
    const requestId = traceIdentifier();
    const username = pickCaseInsensitive(req.body, "username");
    let result;
    try {
      result = await api.passwordHistory({
        username,
        password: pickCaseInsensitive(req.body, "password"),
        apiKey: pickCaseInsensitive(req.body, "apiKey"),
      });
    } catch (err) {
      log.error({ err: (err as Error).message, requestId }, "password history: internal API call failed");
      return res.status(500).type("application/problem+json").json(problemDetails(500, requestId));
    }
    switch (result.outcome) {
      case "unauthorized":
        return res.status(401).type("application/problem+json").json(problemDetails(401, requestId));
      case "invalid":
        return res.status(400).json(errorMessage(400, result.userMessage, "INVALID_REQUEST", requestId));
      case "rejected":
        // Duende answers 400 with status 409 in the body (Azure AD B2C REST error contract).
        return res.status(400).json(errorMessage(409, result.userMessage, result.code, requestId));
      case "ok": {
        const { row } = result;
        const date = (v: string | null) => (v ? dotnetLocalIso(new Date(v)) : null);
        return res.status(200).json({
          id: row.id,
          username: row.username,
          password: row.password,
          createdDate: date(row.createdDate),
          expiredDate: date(row.expiredDate),
        });
      }
    }
  });

  // ───────────────────────────── /Account/ChangePassword ─────────────────────────────

  /** redirect_uris of the client, or null when the client does not exist. */
  async function clientRedirectUris(clientId: string): Promise<string[] | null> {
    try {
      const client = await hydra.getOAuth2Client({ id: clientId });
      return client.redirect_uris ?? [];
    } catch (err) {
      if (await isGone(err)) return null;
      throw err;
    }
  }

  /**
   * ?email=&returnurl=&clientid= (names case-insensitive). The return URL must be one of the client's
   * registered redirect URIs (exact match); it is then kept in an encrypted cookie for the callback,
   * and the browser goes to the change password page of the e-mail address's identity provider.
   */
  r.get("/Account/ChangePassword", async (req, res) => {
    const email = queryValue(req.query, "email");
    const returnUrl = queryValue(req.query, "returnurl");
    const clientId = queryValue(req.query, "clientid");
    if (!clientId) return page(res, 200, "Change password", INVALID_CHANGE_PASSWORD);
    if (clientId.length > 255 || returnUrl.length > MAX_QUERY_VALUE || email.length > 400)
      return page(res, 200, "Change password", INVALID_CHANGE_PASSWORD);

    const redirectUris = await clientRedirectUris(clientId);
    if (!redirectUris || !redirectUris.includes(returnUrl)) {
      log.info({ clientId, reason: redirectUris ? "return_url_not_registered" : "unknown_client" }, "change password rejected");
      return page(res, 200, "Change password", INVALID_CHANGE_PASSWORD);
    }

    const jwe = await new EncryptJWT({ returnUrl, clientId })
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .setIssuedAt()
      .setExpirationTime(`${env.CHANGE_PASSWORD_RETURN_SECONDS}s`)
      .encrypt(cookieKey);
    res.cookie(returnCookie, jwe, { ...cookieOptions, maxAge: env.CHANGE_PASSWORD_RETURN_SECONDS * 1000 });

    const target = await api.changePasswordTarget(email);
    if (target.result !== "ok") {
      log.info({ clientId, reason: target.result, source: "source" in target ? target.source : undefined }, "change password: no target");
      return page(res, 200, "Change password", INVALID_CHANGE_PASSWORD);
    }
    log.info({ clientId, providerId: target.providerId, source: target.source }, "change password: redirecting to identity provider");
    return res.redirect(302, target.url);
  });

  /** Redirect URI of the providers' change password flows: back to the application (+ "#", like Duende). */
  r.get("/Account/CallbackChangePassword", async (req, res) => {
    const value = req.cookies?.[returnCookie] as string | undefined;
    res.clearCookie(returnCookie, cookieOptions);
    let saved: { returnUrl: string; clientId: string } | null = null;
    if (value) {
      try {
        const { payload } = await jwtDecrypt(value, cookieKey);
        if (typeof payload.returnUrl === "string" && typeof payload.clientId === "string")
          saved = { returnUrl: payload.returnUrl, clientId: payload.clientId };
      } catch {
        saved = null;
      }
    }
    // Validated again: the client or its redirect URIs may have changed since the cookie was set.
    if (saved && (await clientRedirectUris(saved.clientId))?.includes(saved.returnUrl)) return res.redirect(302, `${saved.returnUrl}#`);
    return page(
      res,
      400,
      "Change password",
      "Unauthorized",
      "Your change password session has expired. Return to the application and try again.",
    );
  });

  return r;
}
