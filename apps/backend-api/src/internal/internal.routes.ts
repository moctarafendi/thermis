import { timingSafeEqual } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { PROFILE_CLAIMS, emailDomainOf, normaliseEmail } from "@thermis/shared";
import type { AppContext } from "../context.js";
import type { Prisma } from "../lib/prisma.js";
import { parse } from "../http/middleware.js";
import { AppError } from "../lib/errors.js";
import { dummyPasswordHash, verifyPassword } from "../security/password.js";
import { DirectoryLookup, type DirectoryTarget, type LookupOutcome } from "../infrastructure/microsoft-graph/directory-lookup.js";
import { providerAuthority } from "../domain/identity-providers/provider-adapters.js";
import { recordPasswordChange } from "../application/password-history/record-password-change.js";
import { prismaHistoryStore } from "../infrastructure/persistence/prisma-password-history.store.js";
import { TokenIssuanceBuffer } from "./token-stats.js";

/**
 * Private API for trusted infrastructure only:
 *   - the login/consent app (bearer INTERNAL_SERVICE_TOKEN)
 *   - Hydra's token hook (X-Thermis-Hook-Key)
 * Served on a separate listener bound to a private interface; never routed publicly.
 */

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

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

interface CachedStatus {
  at: number;
  value: { applicationId: string; status: string; permissions: string[]; staticClaims: { claimName: string; value: string; target: string }[] } | null;
}

export function internalRouter(ctx: AppContext): Router {
  const r = Router();
  const svc = requireServiceToken(ctx.env.INTERNAL_SERVICE_TOKEN);
  const directory = new DirectoryLookup(ctx.logger.child({ component: "directory-lookup" }));

  // ───────────────────────── login / consent support ─────────────────────────

  // Read on every login page view; application settings change rarely. A change (e.g. disabling an
  // application) takes effect within LOGIN_CONTEXT_CACHE_MS, like the token hook's policy cache.
  const loginContextCache = new Map<string, { at: number; body: unknown }>();
  const LOGIN_CONTEXT_CACHE_MS = 5_000;
  const LOGIN_CONTEXT_CACHE_MAX = 1_000;

  r.get("/v1/login-context", svc, async (req, res) => {
    const clientId = parse(z.string().min(1).max(200), req.query.client_id);
    const hit = loginContextCache.get(clientId);
    if (hit && Date.now() - hit.at < LOGIN_CONTEXT_CACHE_MS) return res.json(hit.body);
    const body = await loadLoginContext(clientId);
    loginContextCache.delete(clientId);
    if (loginContextCache.size >= LOGIN_CONTEXT_CACHE_MAX) loginContextCache.delete(loginContextCache.keys().next().value!);
    loginContextCache.set(clientId, { at: Date.now(), body });
    res.json(body);
  });

  async function loadLoginContext(clientId: string) {
    const oc = await ctx.db.oAuthClient.findUnique({
      where: { hydraClientId: clientId },
      include: {
        application: {
          include: {
            identityProviders: {
              include: { provider: { include: { _count: { select: { emailDomains: { where: { isActive: true } } } } } } },
              orderBy: { provider: { displayOrder: "asc" } },
            },
          },
        },
      },
    });
    if (!oc) return { registered: false };
    const app = oc.application;
    return {
      registered: true,
      application: { id: app.id, name: app.name, status: app.status, type: app.type, requirePkce: app.requirePkce, logoUrl: app.logoUrl },
      providers: app.identityProviders
        .filter((p) => p.provider.status === "ACTIVE")
        .map((p) => ({
          id: p.provider.id,
          slug: p.provider.slug,
          name: p.provider.name,
          type: p.provider.type,
          label: p.provider.loginButtonLabel || p.provider.name,
          isDefault: p.isDefault,
          // Home-realm discovery: the login page asks for the e-mail first when any
          // provider of the application owns an e-mail domain.
          hasEmailDomains: p.provider._count.emailDomains > 0,
        })),
    };
  }

  /**
   * Home-realm discovery (port of the Duende login `OnPost`): validates the e-mail, finds the
   * provider that owns its domain and optionally confirms the account exists upstream.
   * The login app decides what to do with the answer (it knows the application's providers).
   */
  r.post("/v1/home-realm", svc, async (req, res) => {
    const body = parse(z.object({ email: z.string().max(400) }), req.body);
    const email = normaliseEmail(body.email);
    if (!email) return res.json({ result: "invalid_email" });
    const row = await ctx.db.emailDomain.findUnique({
      where: { domain: emailDomainOf(email) },
      include: { provider: { include: { oidc: true, entraId: true, azureB2c: true, externalId: true } } },
    });
    if (!row) return res.json({ result: "unknown_domain" });
    // Deactivated domains are refused outright (Duende: IsActive == false -> "Invalid email domain").
    if (!row.isActive || row.provider.status !== "ACTIVE") return res.json({ result: "inactive_domain" });
    const p = row.provider;

    let lookup: LookupOutcome | "skipped" = "skipped";
    const target = p.userLookupEnabled ? directoryTarget(p) : null;
    if (target) lookup = await directory.userExists(target, email);
    else if (p.userLookupEnabled) ctx.logger.warn({ providerId: p.id }, "user lookup is enabled but the provider has no usable client credentials / tenant");

    res.json({
      result: "ok",
      email,
      provider: { id: p.id, slug: p.slug, type: p.type, name: p.name },
      lookup,
      passwordResetUrl: p.passwordResetUrl,
      groupLabel: row.groupLabel,
    });
  });

  // ───────────────────────── Duende-compatible account endpoints ─────────────────────────

  /**
   * /Account/ChangePassword: where to send this e-mail address (Duende: group AIHO-SO -> Azure AD
   * policy, anything else -> B2C policy). Registered domain: its provider's changePasswordUrl.
   * Unregistered domain: the first active Azure AD B2C provider (displayOrder, then creation date)
   * that has a changePasswordUrl. Like Duende, the domain's isActive flag is not checked.
   */
  r.post("/v1/change-password-target", svc, async (req, res) => {
    const body = parse(z.object({ email: z.string().max(400) }), req.body);
    const email = normaliseEmail(body.email);
    if (!email) return res.json({ result: "invalid_email" });
    const row = await ctx.db.emailDomain.findUnique({
      where: { domain: emailDomainOf(email) },
      select: { provider: { select: { id: true, changePasswordUrl: true } } },
    });
    if (row) {
      if (!row.provider.changePasswordUrl) return res.json({ result: "not_configured", providerId: row.provider.id, source: "email_domain" });
      return res.json({ result: "ok", url: row.provider.changePasswordUrl, providerId: row.provider.id, source: "email_domain" });
    }
    const b2c = await ctx.db.identityProvider.findFirst({
      where: { type: "AZURE_AD_B2C", status: "ACTIVE", AND: [{ changePasswordUrl: { not: null } }, { changePasswordUrl: { not: "" } }] },
      orderBy: [{ displayOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true, changePasswordUrl: true },
    });
    if (!b2c?.changePasswordUrl) return res.json({ result: "not_configured", source: "default_b2c" });
    return res.json({ result: "ok", url: b2c.changePasswordUrl, providerId: b2c.id, source: "default_b2c" });
  });

  const historyStore = prismaHistoryStore(ctx.db);
  const historyConfig = {
    apiSecret: ctx.env.PASSWORD_HISTORY_API_SECRET,
    pepper: ctx.env.PASSWORD_HISTORY_PEPPER,
    limit: ctx.env.PASSWORD_HISTORY_LIMIT,
  };
  if (!historyConfig.apiSecret) ctx.logger.warn("PASSWORD_HISTORY_API_SECRET is not set: /api/PasswordHistory rejects every call");

  /**
   * /api/PasswordHistory (called by Azure AD B2C through the login app). The body is passed through
   * unvalidated on purpose: the outcome for missing fields is decided by the ported Duende logic.
   * Never log the password or the API key.
   */
  r.post("/v1/password-history", svc, async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const result = await recordPasswordChange(historyStore, historyConfig, { username: b.username, password: b.password, apiKey: b.apiKey });
    const username = typeof b.username === "string" ? b.username.slice(0, 200) : null;
    if (result.outcome === "ok") {
      ctx.logger.info({ username, id: result.row.id }, "password history: new password recorded");
      const { row } = result;
      return res.json({
        outcome: "ok",
        row: { ...row, createdDate: row.createdDate?.toISOString() ?? null, expiredDate: row.expiredDate?.toISOString() ?? null },
      });
    }
    const level = result.outcome === "unauthorized" ? "warn" : "info";
    ctx.logger[level]({ username, outcome: result.outcome, code: "code" in result ? result.code : undefined }, "password history: password not accepted");
    return res.json(result);
  });

  function directoryTarget(p: {
    id: string;
    type: string;
    oidc: { clientId: string; clientSecretEnvelope: string | null } | null;
    entraId: { tenantId: string; tenancy: string; cloudInstance: string } | null;
    azureB2c: { tenantId: string; tenantName: string } | null;
    externalId: { tenantId: string; tenantSubdomain: string } | null;
  }): DirectoryTarget | null {
    if (!p.oidc?.clientSecretEnvelope) return null;
    const base = {
      providerId: p.id,
      clientId: p.oidc.clientId,
      clientSecret: ctx.vault.decrypt(p.oidc.clientSecretEnvelope, `idp:${p.id}:client_secret`),
    };
    // A multi-tenant (`organizations`) configuration has no single directory to query.
    if (p.entraId && p.entraId.tenancy === "SINGLE_TENANT") {
      return { ...base, type: "ENTRA_ID", tenantId: p.entraId.tenantId, cloudInstance: p.entraId.cloudInstance, identityIssuer: null };
    }
    const cloud = "https://login.microsoftonline.com";
    if (p.azureB2c) return { ...base, type: "AZURE_AD_B2C", tenantId: p.azureB2c.tenantId, cloudInstance: cloud, identityIssuer: `${p.azureB2c.tenantName}.onmicrosoft.com` };
    if (p.externalId) return { ...base, type: "ENTRA_EXTERNAL_ID", tenantId: p.externalId.tenantId, cloudInstance: cloud, identityIssuer: `${p.externalId.tenantSubdomain}.onmicrosoft.com` };
    return null;
  }

  r.get("/v1/providers/by-slug/:slug", svc, async (req, res) => {
    const slug = parse(z.string().regex(/^[a-z0-9-]{1,50}$/), req.params.slug);
    const p = await ctx.db.identityProvider.findUnique({
      where: { slug },
      include: { oidc: true, entraId: true, azureB2c: true, externalId: true, claimMappings: true },
    });
    if (!p || p.status !== "ACTIVE") throw AppError.notFound("Identity provider");
    res.setHeader("cache-control", "no-store");
    res.json({
      id: p.id,
      slug: p.slug,
      name: p.name,
      type: p.type,
      trustEmail: p.trustEmail,
      passwordResetUrl: p.passwordResetUrl,
      claimMappings: p.claimMappings.map((m) => ({ sourceClaim: m.sourceClaim, targetClaim: m.targetClaim })),
      oidc: p.oidc
        ? {
            issuer: p.oidc.issuer,
            clientId: p.oidc.clientId,
            // Decrypted only for the login app, only over the private listener.
            clientSecret: p.oidc.clientSecretEnvelope ? ctx.vault.decrypt(p.oidc.clientSecretEnvelope, `idp:${p.id}:client_secret`) : null,
            tokenEndpointAuthMethod: p.oidc.tokenEndpointAuthMethod,
            authorizationEndpoint: p.oidc.authorizationEndpoint,
            tokenEndpoint: p.oidc.tokenEndpoint,
            userinfoEndpoint: p.oidc.userinfoEndpoint,
            jwksUri: p.oidc.jwksUri,
            endSessionEndpoint: p.oidc.endSessionEndpoint,
            scopes: p.oidc.scopes,
            usePkce: p.oidc.usePkce,
          }
        : null,
      entra: p.entraId ? { tenancy: p.entraId.tenancy, tenantId: p.entraId.tenantId, allowedTenantIds: p.entraId.allowedTenantIds } : null,
      authority: providerAuthority(p),
      allowInsecure: ctx.env.ALLOW_INSECURE_DISCOVERY,
    });
  });

  r.post("/v1/identities/resolve", svc, async (req, res) => {
    const body = parse(
      z.object({
        providerId: z.string().uuid(),
        upstreamSubject: z.string().min(1).max(300),
        email: z.string().max(320).nullable().optional(),
        displayName: z.string().max(300).nullable().optional(),
        profile: z.record(z.string(), z.unknown()).optional(),
      }),
      req.body,
    );
    const profileClaims = body.profile ? (JSON.parse(JSON.stringify(body.profile)) as Prisma.InputJsonValue) : undefined;
    const identity = await ctx.db.federatedIdentity.upsert({
      where: { providerId_upstreamSubject: { providerId: body.providerId, upstreamSubject: body.upstreamSubject } },
      create: { providerId: body.providerId, upstreamSubject: body.upstreamSubject, email: body.email ?? null, displayName: body.displayName ?? null, profileClaims, lastLoginAt: new Date() },
      update: { email: body.email ?? null, displayName: body.displayName ?? null, profileClaims, lastLoginAt: new Date() },
    });
    res.json({ subject: identity.id });
  });

  r.get("/v1/identities/:subject", svc, async (req, res) => {
    const subject = parse(z.string().uuid(), req.params.subject);
    const identity = await ctx.db.federatedIdentity.findUnique({ where: { id: subject }, include: { provider: { select: { type: true } } } });
    if (identity) {
      const stored = (identity.profileClaims ?? null) as Record<string, unknown> | null;
      // Older rows (before profileClaims existed) fall back to what was always stored.
      const profile = stored ?? { ...(identity.email ? { email: identity.email, email_verified: false, preferred_username: identity.email } : {}), ...(identity.displayName ? { name: identity.displayName } : {}) };
      return res.json({ providerId: identity.providerId, providerType: identity.provider.type, profile });
    }
    // Local accounts use their own id as the Hydra subject.
    const account = await ctx.db.localAccount.findUnique({ where: { id: subject } });
    const local = account ? await ctx.db.identityProvider.findFirst({ where: { type: "LOCAL", status: "ACTIVE" } }) : null;
    if (!account || !local) throw AppError.notFound("Identity");
    res.json({ providerId: local.id, providerType: "LOCAL", profile: { email: account.email, email_verified: true, name: account.displayName, preferred_username: account.email } });
  });

  r.post("/v1/local/verify", svc, async (req, res) => {
    const body = parse(z.object({ email: z.string().max(320), password: z.string().max(1024) }), req.body);
    const email = body.email.trim().toLowerCase();
    const account = await ctx.db.localAccount.findUnique({ where: { email } });
    if (!account) {
      await verifyPassword(body.password, await dummyPasswordHash()); // equalise timing
      return res.json({ ok: false, reason: "invalid_credentials" });
    }
    if (account.status === "DISABLED") return res.json({ ok: false, reason: "invalid_credentials" });
    if (account.lockedUntil && account.lockedUntil > new Date()) return res.json({ ok: false, reason: "locked" });
    const valid = await verifyPassword(body.password, account.passwordHash);
    if (!valid) {
      const failed = account.failedAttempts + 1;
      await ctx.db.localAccount.update({
        where: { id: account.id },
        data: failed >= MAX_FAILED ? { failedAttempts: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) } : { failedAttempts: failed },
      });
      return res.json({ ok: false, reason: failed >= MAX_FAILED ? "locked" : "invalid_credentials" });
    }
    await ctx.db.localAccount.update({ where: { id: account.id }, data: { failedAttempts: 0, lockedUntil: null } });
    const local = await ctx.db.identityProvider.findFirst({ where: { type: "LOCAL", status: "ACTIVE" } });
    res.json({ ok: true, account: { id: account.id, email: account.email, displayName: account.displayName }, providerId: local?.id ?? null });
  });

  r.get("/v1/consent-context", svc, async (req, res) => {
    const clientId = parse(z.string().min(1).max(200), req.query.client_id);
    const oc = await ctx.db.oAuthClient.findUnique({
      where: { hydraClientId: clientId },
      include: { application: { include: { claims: true, scopes: { include: { scope: true } } } } },
    });
    if (!oc) return res.json({ registered: false });
    const scopes = await ctx.db.scope.findMany({ include: { apiResource: true } });
    res.json({
      registered: true,
      application: { id: oc.application.id, name: oc.application.name, status: oc.application.status, logoUrl: oc.application.logoUrl },
      scopes: scopes.map((s) => ({
        name: s.name,
        displayName: s.displayName,
        description: s.description,
        kind: s.kind,
        claims: s.claims.filter((c) => (PROFILE_CLAIMS as readonly string[]).includes(c)),
        showInConsent: s.showInConsent,
        apiResource: s.apiResource?.name ?? null,
      })),
      claims: oc.application.claims.map((c) => ({ claimName: c.claimName, source: c.source, value: c.value, target: c.target })),
    });
  });

  r.post("/v1/auth-events", svc, async (req, res) => {
    const body = parse(
      z.object({
        type: z.enum(["LOGIN_SUCCESS", "LOGIN_FAILURE", "LOGIN_REJECTED", "CONSENT_GRANTED", "CONSENT_DENIED", "LOGOUT"]),
        clientId: z.string().max(200).nullable().optional(),
        providerId: z.string().uuid().nullable().optional(),
        subject: z.string().max(200).nullable().optional(),
        reason: z.string().max(500).nullable().optional(),
      }),
      req.body,
    );
    await ctx.db.authEvent.create({
      data: { type: body.type, clientId: body.clientId ?? null, providerId: body.providerId ?? null, subject: body.subject ?? null, reason: body.reason ?? null },
    });
    res.status(204).end();
  });

  // ─────────────────────────────── Hydra token hook ───────────────────────────────

  const statusCache = new Map<string, CachedStatus>();
  const CACHE_MS = 5_000;
  const tokenStats = ctx.tokenStats ?? new TokenIssuanceBuffer(ctx.db, ctx.logger).start();

  async function clientPolicy(clientId: string): Promise<CachedStatus["value"]> {
    const hit = statusCache.get(clientId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const oc = await ctx.db.oAuthClient.findUnique({
      where: { hydraClientId: clientId },
      include: { application: { include: { permissions: { include: { permission: true } }, claims: true } } },
    });
    const value = oc
      ? {
          applicationId: oc.applicationId,
          status: oc.application.status,
          permissions: oc.application.permissions.map((p) => p.permission.name).sort(),
          staticClaims: oc.application.claims.filter((c) => c.source === "STATIC").map((c) => ({ claimName: c.claimName, value: c.value, target: c.target })),
        }
      : null;
    statusCache.set(clientId, { at: Date.now(), value });
    return value;
  }

  const hookPayload = z.object({
    session: z
      .object({
        extra: z.record(z.string(), z.unknown()).nullable().optional(),
        id_token: z.object({ id_token_claims: z.object({ ext: z.record(z.string(), z.unknown()).nullable().optional() }).passthrough().optional() }).passthrough().nullable().optional(),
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

  r.post("/v1/hooks/token", async (req, res) => {
    if (!constantTimeEquals(req.header("x-thermis-hook-key") ?? "", ctx.env.TOKEN_HOOK_KEY)) {
      throw new AppError(401, "UNAUTHENTICATED", "Invalid hook key");
    }
    const payload = parse(hookPayload, req.body);
    const clientId = payload.request.client_id;
    const grantType = payload.request.grant_types?.[0] ?? "unknown";
    const policy = await clientPolicy(clientId);

    if (policy && policy.status !== "ACTIVE") {
      tokenStats.record(clientId, grantType, true);
      ctx.logger.info({ clientId, grantType, status: policy.status }, "token hook denied token for inactive application");
      return res.status(403).json({ error: "access_denied", error_description: "The application is disabled" });
    }
    tokenStats.record(clientId, grantType, false);
    if (!policy) return res.status(204).end();

    const accessExtra: Record<string, unknown> = { ...(payload.session.extra ?? {}) };
    const idExt: Record<string, unknown> = { ...(payload.session.id_token?.id_token_claims?.ext ?? {}) };
    if (policy.permissions.length) accessExtra.permissions = policy.permissions;
    // Static claims for user flows are applied by the consent app; client_credentials
    // never passes through consent, so they are applied here.
    if (grantType === "client_credentials") {
      for (const c of policy.staticClaims) if (c.target !== "ID_TOKEN") accessExtra[c.claimName] = c.value;
    }
    res.json({ session: { access_token: accessExtra, id_token: idExt } });
  });

  return r;
}
