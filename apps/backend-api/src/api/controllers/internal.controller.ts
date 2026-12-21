// Private API for trusted infrastructure only, served on a separate listener bound to a private
// interface and never routed publicly:
//   - the login/consent app (Authorization: Bearer INTERNAL_SERVICE_TOKEN)
//   - Hydra's token hook (X-Thermis-Hook-Key)
// HTTP only; the use cases live in application/login-support and application/password-history.
import { timingSafeEqual } from "node:crypto";
import { Router, type RequestHandler } from "express";
import type { Logger } from "pino";
import { z } from "zod";
import type { LocalMfaService } from "../../application/login-support/local-mfa.service.js";
import type { LoginPageService } from "../../application/login-support/login-page.service.js";
import type { SignInService } from "../../application/login-support/sign-in.service.js";
import type { TokenHookService } from "../../application/login-support/token-hook.service.js";
import type { SamlServiceProviderConfig } from "@thermis/shared";
import {
  recordPasswordChange,
  type HistoryStore,
  type PasswordHistoryConfig,
} from "../../application/password-history/record-password-change.js";
import { parse } from "../../http/middleware.js";
import { AppError } from "../../lib/errors.js";

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function requireServiceToken(token: string): RequestHandler {
  return (req, _res, next) => {
    const header = req.header("authorization") ?? "";
    const sent = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!constantTimeEquals(sent, token)) throw new AppError(401, "UNAUTHENTICATED", "Invalid service credentials");
    next();
  };
}

export interface InternalServices {
  loginPage: LoginPageService;
  signIn: SignInService;
  localMfa: LocalMfaService;
  tokenHook: TokenHookService;
  passwordHistory: { store: HistoryStore; config: PasswordHistoryConfig };
  /** Service providers of the SAML bridge (tools/saml-bridge). */
  saml: { serviceProviders(): Promise<SamlServiceProviderConfig[]> };
}

export interface InternalAuth {
  serviceToken: string;
  tokenHookKey: string;
}

const clientIdQuery = z.string().min(1).max(200);
const emailBody = z.object({ email: z.string().max(400) });
/** `lookup: false`: the domain route only, without asking Microsoft Graph (SSO / callback checks). */
const homeRealmBody = emailBody.extend({ lookup: z.boolean().optional() });

const mfaAccountBody = z.object({ accountId: z.string().uuid() });
const mfaCodeBody = mfaAccountBody.extend({ code: z.string().max(32) });

const resolveBody = z.object({
  providerId: z.string().uuid(),
  upstreamSubject: z.string().min(1).max(300),
  email: z.string().max(320).nullable().optional(),
  displayName: z.string().max(300).nullable().optional(),
  profile: z.record(z.string(), z.unknown()).optional(),
});

const authEventBody = z.object({
  type: z.enum(["LOGIN_SUCCESS", "LOGIN_FAILURE", "LOGIN_REJECTED", "CONSENT_GRANTED", "CONSENT_DENIED", "LOGOUT"]),
  clientId: z.string().max(200).nullable().optional(),
  providerId: z.string().uuid().nullable().optional(),
  subject: z.string().max(200).nullable().optional(),
  reason: z.string().max(500).nullable().optional(),
});

const hookPayload = z.object({
  session: z
    .object({
      extra: z.record(z.string(), z.unknown()).nullable().optional(),
      id_token: z
        .object({
          id_token_claims: z
            .object({ ext: z.record(z.string(), z.unknown()).nullable().optional() })
            .passthrough()
            .optional(),
        })
        .passthrough()
        .nullable()
        .optional(),
    })
    .passthrough(),
  request: z
    .object({
      client_id: z.string(),
      grant_types: z.array(z.string()).nullable().optional(),
      granted_scopes: z.array(z.string()).nullable().optional(),
      granted_audience: z.array(z.string()).nullable().optional(),
    })
    .passthrough(),
});

export function internalController(services: InternalServices, auth: InternalAuth, logger: Logger): Router {
  const r = Router();
  const svc = requireServiceToken(auth.serviceToken);
  const { loginPage, signIn, localMfa, tokenHook, passwordHistory, saml } = services;
  if (!passwordHistory.config.apiSecret) logger.warn("PASSWORD_HISTORY_API_SECRET is not set: /api/PasswordHistory rejects every call");

  // ───────────────────────── login / consent support ─────────────────────────

  r.get("/v1/login-context", svc, async (req, res) => res.json(await loginPage.loginContext(parse(clientIdQuery, req.query.client_id))));
  r.post("/v1/home-realm", svc, async (req, res) => {
    const body = parse(homeRealmBody, req.body);
    res.json(await loginPage.homeRealm(body.email, { lookup: body.lookup ?? true }));
  });
  r.get("/v1/consent-context", svc, async (req, res) =>
    res.json(await loginPage.consentContext(parse(clientIdQuery, req.query.client_id))),
  );
  r.get("/v1/providers/by-slug/:slug", svc, async (req, res) => {
    const body = await loginPage.providerBySlug(parse(z.string().regex(/^[a-z0-9-]{1,50}$/), req.params.slug));
    res.setHeader("cache-control", "no-store");
    res.json(body);
  });

  r.post("/v1/identities/resolve", svc, async (req, res) => res.json(await signIn.resolveIdentity(parse(resolveBody, req.body))));
  r.get("/v1/identities/:subject", svc, async (req, res) => res.json(await signIn.profile(parse(z.string().uuid(), req.params.subject))));
  r.post("/v1/local/verify", svc, async (req, res) => {
    const body = parse(z.object({ email: z.string().max(320), password: z.string().max(1024) }), req.body);
    res.json(await signIn.verifyLocal(body.email, body.password));
  });
  // Two-factor authentication of local accounts. Secrets and codes: never cached, never logged.
  r.post("/v1/local/mfa/enroll", svc, async (req, res) => {
    const body = parse(mfaAccountBody, req.body);
    res.setHeader("cache-control", "no-store");
    res.json(await localMfa.enroll(body.accountId));
  });
  r.post("/v1/local/mfa/confirm", svc, async (req, res) => {
    const body = parse(mfaCodeBody, req.body);
    res.setHeader("cache-control", "no-store");
    res.json(await localMfa.confirm(body.accountId, body.code));
  });
  r.post("/v1/local/mfa/verify", svc, async (req, res) => {
    const body = parse(mfaCodeBody, req.body);
    res.setHeader("cache-control", "no-store");
    res.json(await localMfa.verify(body.accountId, body.code));
  });
  r.post("/v1/local/mfa/recover", svc, async (req, res) => {
    const body = parse(mfaCodeBody, req.body);
    res.setHeader("cache-control", "no-store");
    res.json(await localMfa.recover(body.accountId, body.code));
  });
  r.post("/v1/federation-transactions/consume", svc, async (req, res) => {
    const body = parse(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: z.iso.datetime() }), req.body);
    res.json(await signIn.consumeFederationTransaction(body.id, new Date(body.expiresAt)));
  });
  r.post("/v1/auth-events", svc, async (req, res) => {
    await signIn.recordEvent(parse(authEventBody, req.body));
    res.status(204).end();
  });

  // ───────────────────────── SAML bridge ─────────────────────────

  /** Active SAML applications: SP metadata and settings, and the bridge's OAuth client per application. */
  r.get("/v1/saml/service-providers", svc, async (_req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json({ serviceProviders: await saml.serviceProviders() });
  });

  // ───────────────────────── Duende-compatible account endpoints ─────────────────────────

  r.post("/v1/change-password-target", svc, async (req, res) =>
    res.json(await loginPage.changePasswordTarget(parse(emailBody, req.body).email)),
  );

  /**
   * /api/PasswordHistory (called by Azure AD B2C through the login app). The body is passed through
   * unvalidated on purpose: the outcome for missing fields is decided by the ported Duende logic.
   * Never log the password or the API key.
   */
  r.post("/v1/password-history", svc, async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const result = await recordPasswordChange(passwordHistory.store, passwordHistory.config, {
      username: b.username,
      password: b.password,
      apiKey: b.apiKey,
    });
    const username = typeof b.username === "string" ? b.username.slice(0, 200) : null;
    if (result.outcome === "ok") {
      logger.info({ username, id: result.row.id }, "password history: new password recorded");
      const { row } = result;
      return res.json({
        outcome: "ok",
        row: { ...row, createdDate: row.createdDate?.toISOString() ?? null, expiredDate: row.expiredDate?.toISOString() ?? null },
      });
    }
    const level = result.outcome === "unauthorized" ? "warn" : "info";
    logger[level](
      { username, outcome: result.outcome, code: "code" in result ? result.code : undefined },
      "password history: password not accepted",
    );
    return res.json(result);
  });

  // ─────────────────────────────── Hydra token hook ───────────────────────────────

  r.post("/v1/hooks/token", async (req, res) => {
    if (!constantTimeEquals(req.header("x-thermis-hook-key") ?? "", auth.tokenHookKey)) {
      throw new AppError(401, "UNAUTHENTICATED", "Invalid hook key");
    }
    const payload = parse(hookPayload, req.body);
    const clientId = payload.request.client_id;
    const grantType = payload.request.grant_types?.[0] ?? "unknown";
    const { decision, policy } = await tokenHook.decide(clientId, grantType, {
      accessExtra: payload.session.extra ?? {},
      idTokenExt: payload.session.id_token?.id_token_claims?.ext ?? {},
    });
    if (decision.kind === "deny") {
      logger.info({ clientId, grantType, status: policy?.status }, "token hook denied token for inactive application");
      return res.status(403).json({ error: "access_denied", error_description: "The application is disabled" });
    }
    if (decision.kind === "unchanged") return res.status(204).end();
    res.json({ session: { access_token: decision.accessToken, id_token: decision.idToken } });
  });

  return r;
}
