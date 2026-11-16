import { randomBytes } from "node:crypto";
import { Router, type Request, type Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import * as oidc from "openid-client";
import type { OAuth2Api, OAuth2LoginRequest } from "@ory/hydra-client-fetch";
import type { Logger } from "pino";
import type { AuthEnv } from "../env.js";
import { mapProfile, relyingParty, tenantAllowed, upstreamAddresses, upstreamSubject, type Profile } from "../federation.js";
import { normaliseEmail } from "@thermis/shared";
import { decideHomeRealm, isB2cForgotPassword, usesHomeRealmDiscovery } from "../home-realm.js";
import { isGone } from "../hydra.js";
import { reauthenticationUrl } from "../reauth.js";
import type { ConsentContext, InternalApi, LoginContext } from "../internal-api.js";
import { incomingCallbackUrl, publicPath, publicUrl } from "../public-path.js";
import { Csrf, TransactionStore } from "../state.js";
import { html, layout, type Raw } from "../views.js";

interface Deps {
  env: AuthEnv;
  hydra: OAuth2Api;
  api: InternalApi;
  logger: Logger;
}

/** Context handed from login acceptance to the consent step (stored by Hydra). */
interface LoginSessionContext {
  providerId: string;
  providerType: string;
  profile: Profile;
}

// Hydra v26 challenges are encrypted, base64-encoded flow tokens (may include padding).
const CHALLENGE_RE = /^[A-Za-z0-9_.~+/=-]{10,8192}$/;
const challengeOf = (v: unknown) => (typeof v === "string" && CHALLENGE_RE.test(v) ? v : null);

export function flowRouter({ env, hydra, api, logger }: Deps): Router {
  const r = Router();
  const csrf = new Csrf(env.secureCookies);
  const txStore = new TransactionStore(env.COOKIE_SECRET, env.secureCookies);
  // Routes are mounted at the root (the reverse proxy strips the public prefix), so every URL a browser
  // follows is built with `pub()`, which puts the prefix back (/auth/login, /auth/consent, ...).
  const pub = (path: string) => publicPath(env.basePath, path);
  const callbackUrl = (slug: string) => publicUrl(env.PUBLIC_URL, `/federation/callback/${slug}`);

  const page = (res: Response, status: number, title: string, body: Raw, app?: { name?: string | null; logoUrl?: string | null }) =>
    res.status(status).type("html").send(layout(title, body, { appName: app?.name ?? null, appLogo: app?.logoUrl ?? null, basePath: env.basePath }));

  const errorPage = (res: Response, status: number, title: string, message: string, retry?: string | null, app?: { name?: string | null; logoUrl?: string | null }) =>
    page(
      res,
      status,
      title,
      html`<h1>${title}</h1><p class="muted">${message}</p>${retry ? html`<a class="btn btn-primary" href="${retry}">Try again</a>` : ""}`,
      app,
    );

  /** Rejects the login request in Hydra and shows the access-denied page with a way back. */
  async function deny(res: Response, challenge: string, clientId: string | null, reason: string, userMessage: string, app?: { name?: string | null; logoUrl?: string | null }) {
    api.event("LOGIN_REJECTED", { clientId, reason });
    const { redirect_to } = await hydra.rejectOAuth2LoginRequest({ loginChallenge: challenge, rejectOAuth2Request: { error: "access_denied", error_description: reason } });
    return page(
      res,
      403,
      "Access denied",
      html`<h1>Access denied</h1><p class="muted">${userMessage}</p><a class="btn" href="${redirect_to}">Return to the application</a>`,
      app,
    );
  }

  async function acceptLogin(res: Response, challenge: string, subject: string, ctx: LoginSessionContext, remember: boolean, amr: string[], clientId: string | null) {
    const { redirect_to } = await hydra.acceptOAuth2LoginRequest({
      loginChallenge: challenge,
      acceptOAuth2LoginRequest: {
        subject,
        remember,
        remember_for: remember ? env.REMEMBER_LOGIN_SECONDS : 0,
        ...(amr.length ? { amr } : {}),
        context: ctx,
      },
    });
    api.event("LOGIN_SUCCESS", { clientId, providerId: ctx.providerId, subject });
    res.redirect(303, redirect_to);
  }

  /**
   * Shared policy gate for every step that touches a login challenge: the client must be
   * a registered, active Thermis application and must satisfy its PKCE policy.
   */
  async function loginGate(req: Request, res: Response, challenge: string): Promise<{ lr: OAuth2LoginRequest; ctx: Required<LoginContext> } | null> {
    let lr: OAuth2LoginRequest;
    try {
      lr = await hydra.getOAuth2LoginRequest({ loginChallenge: challenge });
    } catch (err) {
      if (await isGone(err)) {
        errorPage(res, 410, "Sign-in expired", "This sign-in request has expired or was already used. Return to the application and start again.");
        return null;
      }
      throw err;
    }
    const clientId = lr.client.client_id ?? null;
    const ctx = await api.loginContext(clientId ?? "");
    if (!ctx.registered || !ctx.application) {
      await deny(res, challenge, clientId, "application_not_registered", "This application is not registered with the identity platform.");
      return null;
    }
    const app = { name: ctx.application.name, logoUrl: ctx.application.logoUrl };
    if (ctx.application.status !== "ACTIVE") {
      await deny(res, challenge, clientId, "application_disabled", "This application has been disabled by an administrator.", app);
      return null;
    }
    if (ctx.application.requirePkce) {
      const url = new URL(lr.request_url);
      if (!url.searchParams.get("code_challenge") || url.searchParams.get("code_challenge_method") !== "S256") {
        await deny(res, challenge, clientId, "pkce_required", "This application must use PKCE (S256) to sign users in.", app);
        return null;
      }
    }
    return { lr, ctx: ctx as Required<LoginContext> };
  }

  const TYPE_LABEL: Record<string, string> = {
    ENTRA_ID: "Microsoft Entra ID",
    AZURE_AD_B2C: "Azure AD B2C",
    ENTRA_EXTERNAL_ID: "Microsoft Entra External ID",
    GENERIC_OIDC: "OpenID Connect",
  };
  const federateHref = (challenge: string, slug: string) => pub(`/login/federate?login_challenge=${encodeURIComponent(challenge)}&provider=${encodeURIComponent(slug)}`);

  /**
   * Sign-in page. Two layouts:
   *  - e-mail first (home-realm discovery) when a provider of the application owns an e-mail
   *    domain: one e-mail field with "Continue" and "Forgot password?", like the Duende page;
   *    `step: "password"` is its second step for local accounts;
   *  - otherwise one button per provider plus the local e-mail/password form.
   */
  function renderLogin(res: Response, req: Request, challenge: string, ctx: Required<LoginContext>, opts: { error?: string; email?: string; step?: "password" } = {}) {
    const { error, email = "" } = opts;
    const token = csrf.issue(req, res);
    const local = ctx.providers.find((p) => p.type === "LOCAL");
    const external = ctx.providers.filter((p) => p.type !== "LOCAL");
    const hrd = usesHomeRealmDiscovery(ctx.providers);
    const app = { name: ctx.application.name, logoUrl: ctx.application.logoUrl };
    const alert = error ? html`<div class="alert" role="alert">${error}</div>` : "";
    const providerButtons = (list: typeof external) =>
      list.length
        ? html`<div class="stack">${list.map(
            (p) => html`<a class="btn ${p.isDefault && !hrd ? "btn-primary" : ""}" href="${federateHref(challenge, p.slug)}">${p.label} <span class="provider-type">${TYPE_LABEL[p.type] ?? ""}</span></a>`,
          )}</div>`
        : "";

    if (hrd && opts.step === "password" && local) {
      const body = html`
        <h1>Sign in</h1>
        <p class="muted">Enter the password for <strong>${email}</strong>.</p>
        ${alert}
        <form method="post" action="${pub("/login/local")}" autocomplete="on">
          <input type="hidden" name="_csrf" value="${token}">
          <input type="hidden" name="login_challenge" value="${challenge}">
          <input type="hidden" name="step" value="password">
          <input type="hidden" name="email" value="${email}" autocomplete="username">
          <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" required autocomplete="current-password" autofocus></div>
          <label class="check"><input type="checkbox" name="remember" value="1"> Keep me signed in on this device</label>
          <button class="btn btn-primary" type="submit">${local.label}</button>
        </form>
        <p class="small"><a href="${pub(`/login?login_challenge=${encodeURIComponent(challenge)}`)}">Use a different e-mail address</a></p>`;
      return page(res, error ? 401 : 200, "Sign in", body, app);
    }

    if (hrd) {
      const others = external.filter((p) => !p.hasEmailDomains);
      // "Continue" comes first in the form so that pressing Enter signs in (the first
      // submit button is the implicit one), never "Forgot password".
      const body = html`
        <h1>Sign in</h1>
        <p class="muted">Use your company e-mail address.</p>
        ${alert}
        <form method="post" action="${pub("/login/identify")}" autocomplete="on">
          <input type="hidden" name="_csrf" value="${token}">
          <input type="hidden" name="login_challenge" value="${challenge}">
          <div class="field"><label for="email">E-mail</label><input id="email" name="email" type="email" required autocomplete="username" inputmode="email" value="${email}" autofocus placeholder="name@company.co.id"></div>
          <div class="stack">
            <button class="btn btn-primary" type="submit" name="action" value="login">Continue</button>
            <button class="btn" type="submit" name="action" value="forgot">Forgot password?</button>
          </div>
        </form>
        ${others.length ? html`<div class="divider">or</div>${providerButtons(others)}` : ""}`;
      return page(res, error ? 401 : 200, "Sign in", body, app);
    }

    const body = html`
      <h1>Sign in</h1>
      <p class="muted">Choose how you want to sign in.</p>
      ${alert}
      ${providerButtons(external)}
      ${local && external.length ? html`<div class="divider">or</div>` : ""}
      ${local
        ? html`<form method="post" action="${pub("/login/local")}" autocomplete="on">
            <input type="hidden" name="_csrf" value="${token}">
            <input type="hidden" name="login_challenge" value="${challenge}">
            <div class="field"><label for="email">E-mail</label><input id="email" name="email" type="email" required autocomplete="username" value="${email}" ${email ? "" : "autofocus"}></div>
            <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" required autocomplete="current-password" ${email ? "autofocus" : ""}></div>
            <label class="check"><input type="checkbox" name="remember" value="1"> Keep me signed in on this device</label>
            <button class="btn ${external.length ? "" : "btn-primary"}" type="submit">${local.label}</button>
          </form>`
        : ""}`;
    return page(res, error ? 401 : 200, "Sign in", body, app);
  }

  /** Remembers the login challenge while the user resets a password at Microsoft. */
  const resetCookie = `${env.secureCookies ? "__Host-" : ""}thermis_pwreset`;
  function startPasswordReset(res: Response, challenge: string, url: string) {
    res.cookie(resetCookie, challenge, { httpOnly: true, secure: env.secureCookies, sameSite: "lax", path: "/", maxAge: 30 * 60_000 });
    return res.redirect(303, url);
  }

  // ───────────────────────────── login ─────────────────────────────

  r.get("/login", async (req, res) => {
    const challenge = challengeOf(req.query.login_challenge);
    if (!challenge) return errorPage(res, 400, "Invalid request", "The sign-in request is missing or malformed.");
    const gate = await loginGate(req, res, challenge);
    if (!gate) return;
    const { lr, ctx } = gate;
    const clientId = lr.client.client_id ?? null;

    if (lr.skip) {
      // Hydra already has an authenticated session for this browser. It may only be reused if
      // the provider that established it is allowed for this application.
      const allowed = new Set(ctx.providers.map((p) => p.id));
      const known = await api.identity(lr.subject);
      const identityProvider = known?.providerId ?? null;
      if (identityProvider && !allowed.has(identityProvider)) {
        // The session belongs to a sign-in method this application does not accept (for example a
        // B2C user opening the admin portal). Do not dead-end: have Hydra authenticate again, which
        // shows this application's own sign-in options. Asked only once; a request that already
        // forces login falls through to the denial below.
        const again = reauthenticationUrl(lr.request_url);
        if (again) {
          api.event("LOGIN_REJECTED", { clientId, providerId: identityProvider, reason: "session_provider_not_allowed_reauth" });
          return res.redirect(303, again);
        }
        return deny(res, challenge, clientId, "provider_not_allowed", "Your current session was established with a sign-in method that this application does not accept. Sign out and sign in again.", ctx.application);
      }
      // Carry the profile over so this application's id_token gets the same claims as the first one.
      const context: LoginSessionContext | undefined = known ? { providerId: known.providerId, providerType: known.providerType, profile: known.profile as Profile } : undefined;
      const { redirect_to } = await hydra.acceptOAuth2LoginRequest({ loginChallenge: challenge, acceptOAuth2LoginRequest: { subject: lr.subject, ...(context ? { context } : {}) } });
      api.event("LOGIN_SUCCESS", { clientId, subject: lr.subject, reason: "sso_session" });
      return res.redirect(303, redirect_to);
    }

    if (ctx.providers.length === 0) {
      return deny(res, challenge, clientId, "no_identity_provider", "No sign-in method is configured for this application.", ctx.application);
    }
    const only = ctx.providers.length === 1 ? ctx.providers[0]! : null;
    if (only && only.type !== "LOCAL" && !only.hasEmailDomains) {
      return res.redirect(303, federateHref(challenge, only.slug));
    }
    return renderLogin(res, req, challenge, ctx);
  });

  const localLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
    handler: (_req, res) => errorPage(res, 429, "Too many attempts", "Too many sign-in attempts from this network. Wait a few minutes and try again."),
  });

  r.post("/login/local", localLimiter, async (req, res) => {
    const challenge = challengeOf(req.body?.login_challenge);
    if (!challenge || !csrf.verify(req)) return errorPage(res, 403, "Request rejected", "Your session expired or the form was tampered with. Return to the application and try again.");
    const gate = await loginGate(req, res, challenge);
    if (!gate) return;
    const { lr, ctx } = gate;
    const clientId = lr.client.client_id ?? null;
    const local = ctx.providers.find((p) => p.type === "LOCAL");
    if (!local) return deny(res, challenge, clientId, "provider_not_allowed", "Local accounts are not allowed for this application.", ctx.application);

    const email = String(req.body?.email ?? "").trim().slice(0, 320);
    const password = String(req.body?.password ?? "").slice(0, 1024);
    const result = await api.verifyLocal(email, password);
    if (!result.ok || !result.account) {
      api.event("LOGIN_FAILURE", { clientId, providerId: local.id, reason: result.reason ?? "invalid_credentials" });
      const message = result.reason === "locked" ? "This account is temporarily locked after repeated failed attempts. Try again later." : "Incorrect e-mail or password.";
      return renderLogin(res, req, challenge, ctx, { error: message, email, ...(req.body?.step === "password" ? { step: "password" as const } : {}) });
    }
    const { subject } = await api.resolveIdentity({ providerId: local.id, upstreamSubject: result.account.id, email: result.account.email, displayName: result.account.displayName });
    const profile: Profile = { email: result.account.email, email_verified: true, name: result.account.displayName, preferred_username: result.account.email };
    return acceptLogin(res, challenge, subject, { providerId: local.id, providerType: "LOCAL", profile }, req.body?.remember === "1", ["pwd"], clientId);
  });

  // ─────────────────── home-realm discovery (e-mail first) ───────────────────

  // Each attempt can query Microsoft Graph and reveals whether a domain is registered:
  // throttle per client address.
  const identifyLimiter = rateLimit({
    windowMs: 5 * 60_000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
    handler: (_req, res) => errorPage(res, 429, "Too many attempts", "Too many sign-in attempts from this network. Wait a few minutes and try again."),
  });

  r.post("/login/identify", identifyLimiter, async (req, res) => {
    const challenge = challengeOf(req.body?.login_challenge);
    if (!challenge || !csrf.verify(req)) return errorPage(res, 403, "Request rejected", "Your session expired or the form was tampered with. Return to the application and try again.");
    const gate = await loginGate(req, res, challenge);
    if (!gate) return;
    const { lr, ctx } = gate;
    const clientId = lr.client.client_id ?? null;
    const typed = String(req.body?.email ?? "").slice(0, 320);
    const action = req.body?.action === "forgot" ? "forgot" : "login";

    const decision = decideHomeRealm(await api.homeRealm(typed), ctx.providers, action, typed);
    switch (decision.kind) {
      case "error":
        api.event("LOGIN_FAILURE", { clientId, reason: decision.reason });
        return renderLogin(res, req, challenge, ctx, { error: decision.message, email: typed.trim() });
      case "local":
        return renderLogin(res, req, challenge, ctx, { email: decision.email, step: "password" });
      case "reset":
        api.event("LOGIN_FAILURE", { clientId, providerId: decision.providerId, reason: "password_reset_started" });
        return startPasswordReset(res, challenge, decision.url);
      case "federate":
        return res.redirect(303, `${federateHref(challenge, decision.slug)}&login_hint=${encodeURIComponent(decision.loginHint)}`);
    }
  });

  /**
   * Register this URL ({PUBLIC_URL}/login/password-reset/return, e.g. https://stg-thermis.astra.co.id/auth/login/password-reset/return) as the redirect
   * URI of the password reset flow. It resumes the sign-in that was in progress, like the
   * Duende `ReturnUrlResetPassword` cookie did.
   */
  r.get("/login/password-reset/return", (req, res) => {
    const challenge = challengeOf(req.cookies?.[resetCookie]);
    res.clearCookie(resetCookie, { httpOnly: true, secure: env.secureCookies, sameSite: "lax", path: "/" });
    if (challenge) return res.redirect(303, pub(`/login?login_challenge=${encodeURIComponent(challenge)}`));
    return page(res, 200, "Password updated", html`<h1>Password reset finished</h1><p class="muted">Return to the application and sign in with your new password.</p>`);
  });

  // ───────────────────────────── federation ─────────────────────────────

  r.get("/login/federate", async (req, res) => {
    const challenge = challengeOf(req.query.login_challenge);
    const slug = typeof req.query.provider === "string" ? req.query.provider : "";
    if (!challenge || !/^[a-z0-9-]{1,50}$/.test(slug)) return errorPage(res, 400, "Invalid request", "The sign-in request is missing or malformed.");
    const gate = await loginGate(req, res, challenge);
    if (!gate) return;
    const { lr, ctx } = gate;
    const assigned = ctx.providers.find((p) => p.slug === slug && p.type !== "LOCAL");
    if (!assigned) return deny(res, challenge, lr.client.client_id ?? null, "provider_not_allowed", "This sign-in method is not allowed for this application.", ctx.application);

    const provider = await api.provider(slug);
    const config = relyingParty(provider);
    const state = randomBytes(24).toString("base64url");
    const nonce = oidc.randomNonce();
    const verifier = provider.oidc!.usePkce ? oidc.randomPKCECodeVerifier() : null;
    // The address typed on the e-mail-first page wins over the client's login_hint. Only the typed
    // address is enforced: the upstream account must belong to the person who typed it.
    const typedEmail = normaliseEmail(req.query.login_hint) ?? null;
    const forced = req.query.force === "1";
    await txStore.save(res, { challenge, provider: slug, state, nonce, verifier, expectedEmail: typedEmail, forced });

    const params: Record<string, string> = {
      redirect_uri: callbackUrl(slug),
      scope: provider.oidc!.scopes.join(" "),
      state,
      nonce,
      response_type: "code",
    };
    if (verifier) {
      params.code_challenge = await oidc.calculatePKCECodeChallenge(verifier);
      params.code_challenge_method = "S256";
    }
    // Propagate re-authentication requirements from the original authorization request.
    const original = new URL(lr.request_url).searchParams;
    if (forced || original.get("prompt")?.split(" ").includes("login")) params.prompt = "login";
    const maxAge = original.get("max_age");
    if (maxAge && /^\d{1,9}$/.test(maxAge)) params.max_age = maxAge;
    const hint = typedEmail ?? lr.oidc_context?.login_hint;
    if (hint && hint.length < 320) params.login_hint = hint;
    return res.redirect(303, oidc.buildAuthorizationUrl(config, params).href);
  });

  r.get("/federation/callback/:slug", async (req, res) => {
    const slug = String(req.params.slug);
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const tx = await txStore.take(req, res, state);
    if (!tx || tx.provider !== slug) {
      return errorPage(res, 400, "Sign-in expired", "We could not match this response to a sign-in in progress. Return to the application and start again.");
    }
    const retry = pub(`/login?login_challenge=${encodeURIComponent(tx.challenge)}`);
    const provider = await api.provider(slug).catch(() => null);
    if (!provider?.oidc) return errorPage(res, 503, "Sign-in unavailable", "This sign-in method is currently unavailable.", retry);

    if (typeof req.query.error === "string") {
      const desc = typeof req.query.error_description === "string" ? req.query.error_description.slice(0, 200) : "";
      if (isB2cForgotPassword(provider.type, desc) && provider.passwordResetUrl) {
        return startPasswordReset(res, tx.challenge, provider.passwordResetUrl);
      }
      api.event("LOGIN_FAILURE", { providerId: provider.id, reason: `upstream:${req.query.error.slice(0, 50)}` });
      logger.info({ provider: slug, error: req.query.error, desc }, "upstream identity provider returned an error");
      return errorPage(res, 401, "Authentication error", req.query.error === "access_denied" ? "Sign-in was cancelled or denied by the identity provider." : `${provider.name} could not complete the sign-in.`, retry);
    }

    let claims: oidc.IDToken;
    let accessToken: string | undefined;
    try {
      const config = relyingParty(provider);
      // Public URL incl. prefix (the proxy strips it from req.originalUrl): see incomingCallbackUrl().
      const current = incomingCallbackUrl(env.PUBLIC_URL, slug, req.originalUrl);
      // openid-client validates: state, issuer, ID token signature (JWKS), audience,
      // azp, expiry, nonce and (when PKCE is used) the code verifier binding.
      const tokens = await oidc.authorizationCodeGrant(config, current, {
        expectedState: tx.state,
        expectedNonce: tx.nonce,
        ...(tx.verifier ? { pkceCodeVerifier: tx.verifier } : {}),
        idTokenExpected: true,
      });
      claims = tokens.claims()!;
      accessToken = tokens.access_token;
      if (provider.type === "GENERIC_OIDC" && provider.oidc.userinfoEndpoint && accessToken && !claims.email) {
        const info = await oidc.fetchUserInfo(config, accessToken, claims.sub);
        claims = { ...info, ...claims };
      }
    } catch (err) {
      api.event("LOGIN_FAILURE", { providerId: provider.id, reason: "token_validation_failed" });
      logger.warn({ provider: slug, err: (err as Error).message, code: (err as { code?: string }).code }, "upstream token validation failed");
      return errorPage(res, 401, "Authentication error", `The response from ${provider.name} could not be verified.`, retry);
    }
    // The upstream token is discarded here; Hydra issues the tokens the application receives.
    accessToken = undefined;

    if (!tenantAllowed(provider, claims)) {
      api.event("LOGIN_REJECTED", { providerId: provider.id, reason: "tenant_not_allowed" });
      return errorPage(res, 403, "Access denied", "Your organisation is not allowed to sign in to this platform.");
    }

    const gate = await loginGate(req, res, tx.challenge);
    if (!gate) return;
    const clientId = gate.lr.client.client_id ?? null;
    if (!gate.ctx.providers.some((p) => p.id === provider.id)) {
      return deny(res, tx.challenge, clientId, "provider_not_allowed", "This sign-in method is not allowed for this application.", gate.ctx.application);
    }
    const profile = mapProfile(provider, claims as Record<string, unknown>);
    // The provider may answer with a different account than the one typed (for example it reused a
    // browser session left over from someone else). Ask it to re-authenticate once, then give up.
    if (tx.expectedEmail && profile.email && !upstreamAddresses(provider, claims as Record<string, unknown>, profile.email).has(tx.expectedEmail)) {
      api.event("LOGIN_REJECTED", { clientId, providerId: provider.id, reason: tx.forced ? "account_mismatch" : "account_mismatch_retry" });
      if (!tx.forced) {
        return res.redirect(303, `${federateHref(tx.challenge, slug)}&login_hint=${encodeURIComponent(tx.expectedEmail)}&force=1`);
      }
      return deny(res, tx.challenge, clientId, "account_mismatch", `You entered ${tx.expectedEmail} but signed in as a different account. Start again and sign in with the address you entered.`, gate.ctx.application);
    }
    const { subject } = await api.resolveIdentity({
      providerId: provider.id,
      upstreamSubject: upstreamSubject(provider, claims),
      email: profile.email ?? null,
      displayName: profile.name ?? null,
      profile: profile as Record<string, unknown>,
    });
    const amr = Array.isArray(claims.amr) ? claims.amr.filter((x): x is string => typeof x === "string").slice(0, 10) : [];
    // Federated sign-ins establish a Hydra SSO session (REMEMBER_LOGIN_SECONDS) so other
    // applications that accept this provider sign the user in without another redirect.
    return acceptLogin(res, tx.challenge, subject, { providerId: provider.id, providerType: provider.type, profile }, true, amr, clientId);
  });

  // ───────────────────────────── consent ─────────────────────────────

  function buildSession(granted: string[], ctx: ConsentContext, login: LoginSessionContext | null) {
    const profile = (login?.profile ?? {}) as Record<string, unknown>;
    const idToken: Record<string, unknown> = {};
    const accessToken: Record<string, unknown> = {};
    for (const scope of ctx.scopes ?? []) {
      if (!granted.includes(scope.name) || scope.kind !== "IDENTITY") continue;
      for (const claim of scope.claims) if (profile[claim] !== undefined) idToken[claim] = profile[claim];
    }
    for (const c of ctx.claims ?? []) {
      const value = c.source === "STATIC" ? c.value : profile[c.value];
      if (value === undefined) continue;
      if (c.target !== "ACCESS_TOKEN") idToken[c.claimName] = value;
      if (c.target !== "ID_TOKEN") accessToken[c.claimName] = value;
    }
    if (login) accessToken.idp = login.providerType;
    return { id_token: idToken, access_token: accessToken };
  }

  r.get("/consent", async (req, res) => {
    const challenge = challengeOf(req.query.consent_challenge);
    if (!challenge) return errorPage(res, 400, "Invalid request", "The consent request is missing or malformed.");
    let cr;
    try {
      cr = await hydra.getOAuth2ConsentRequest({ consentChallenge: challenge });
    } catch (err) {
      if (await isGone(err)) return errorPage(res, 410, "Request expired", "This request has expired. Return to the application and start again.");
      throw err;
    }
    const clientId = cr.client?.client_id ?? null;
    const ctx = await api.consentContext(clientId ?? "");
    if (!ctx.registered || ctx.application?.status !== "ACTIVE") {
      const { redirect_to } = await hydra.rejectOAuth2ConsentRequest({ consentChallenge: challenge, rejectOAuth2Request: { error: "access_denied", error_description: "application_disabled" } });
      return res.redirect(303, redirect_to);
    }
    const requested = cr.requested_scope ?? [];
    const audience = cr.requested_access_token_audience ?? [];
    const login = (cr.context ?? null) as LoginSessionContext | null;

    if (cr.skip || cr.client?.skip_consent) {
      const { redirect_to } = await hydra.acceptOAuth2ConsentRequest({
        consentChallenge: challenge,
        // Re-accepting a remembered (skip) consent keeps the existing remembered session.
        acceptOAuth2ConsentRequest: { grant_scope: requested, grant_access_token_audience: audience, remember: false, session: buildSession(requested, ctx, login) },
      });
      api.event("CONSENT_GRANTED", { clientId, subject: cr.subject ?? null, reason: cr.skip ? "remembered" : "first_party" });
      return res.redirect(303, redirect_to);
    }

    const token = csrf.issue(req, res);
    const visible = (ctx.scopes ?? []).filter((s) => requested.includes(s.name) && s.showInConsent);
    const unknown = requested.filter((s) => !(ctx.scopes ?? []).some((x) => x.name === s));
    const body = html`
      <h1>Allow access?</h1>
      <p class="muted"><strong>${ctx.application!.name}</strong> is requesting permission to:</p>
      <ul class="scopes">
        ${visible.map((s) => html`<li><div class="name">${s.displayName}</div>${s.description ? html`<div class="muted small">${s.description}${s.apiResource ? html` · ${s.apiResource}` : ""}</div>` : ""}</li>`)}
        ${unknown.map((s) => html`<li><div class="name"><code>${s}</code></div></li>`)}
        ${visible.length + unknown.length === 0 ? html`<li><div class="name">Confirm your identity</div></li>` : ""}
      </ul>
      ${login?.profile?.email ? html`<p class="muted small">Signed in as ${login.profile.email}</p>` : ""}
      <form method="post" action="${pub("/consent")}">
        <input type="hidden" name="_csrf" value="${token}">
        <input type="hidden" name="consent_challenge" value="${challenge}">
        <label class="check"><input type="checkbox" name="remember" value="1" checked> Remember this decision</label>
        <div class="row">
          <button class="btn" type="submit" name="decision" value="deny">Deny</button>
          <button class="btn btn-primary" type="submit" name="decision" value="allow">Allow</button>
        </div>
      </form>`;
    return page(res, 200, "Consent", body, ctx.application);
  });

  r.post("/consent", async (req, res) => {
    const challenge = challengeOf(req.body?.consent_challenge);
    if (!challenge || !csrf.verify(req)) return errorPage(res, 403, "Request rejected", "Your session expired or the form was tampered with.");
    const cr = await hydra.getOAuth2ConsentRequest({ consentChallenge: challenge });
    const clientId = cr.client?.client_id ?? null;
    if (req.body?.decision !== "allow") {
      const { redirect_to } = await hydra.rejectOAuth2ConsentRequest({ consentChallenge: challenge, rejectOAuth2Request: { error: "access_denied", error_description: "The user denied the request" } });
      api.event("CONSENT_DENIED", { clientId, subject: cr.subject ?? null });
      return res.redirect(303, redirect_to);
    }
    const ctx = await api.consentContext(clientId ?? "");
    if (!ctx.registered || ctx.application?.status !== "ACTIVE") return errorPage(res, 403, "Access denied", "This application has been disabled by an administrator.");
    const requested = cr.requested_scope ?? [];
    const remember = req.body?.remember === "1";
    const { redirect_to } = await hydra.acceptOAuth2ConsentRequest({
      consentChallenge: challenge,
      acceptOAuth2ConsentRequest: {
        grant_scope: requested,
        grant_access_token_audience: cr.requested_access_token_audience ?? [],
        remember,
        remember_for: remember ? env.REMEMBER_CONSENT_SECONDS : 0,
        session: buildSession(requested, ctx, (cr.context ?? null) as LoginSessionContext | null),
      },
    });
    api.event("CONSENT_GRANTED", { clientId, subject: cr.subject ?? null });
    return res.redirect(303, redirect_to);
  });

  // ───────────────────────────── logout ─────────────────────────────

  r.get("/logout", async (req, res) => {
    const challenge = challengeOf(req.query.logout_challenge);
    if (!challenge) return errorPage(res, 400, "Invalid request", "The sign-out request is missing or malformed.");
    let lr;
    try {
      lr = await hydra.getOAuth2LogoutRequest({ logoutChallenge: challenge });
    } catch (err) {
      if (await isGone(err)) return errorPage(res, 410, "Request expired", "This sign-out request has expired.");
      throw err;
    }
    if (lr.client?.skip_logout_consent) {
      const { redirect_to } = await hydra.acceptOAuth2LogoutRequest({ logoutChallenge: challenge });
      api.event("LOGOUT", { clientId: lr.client?.client_id ?? null, subject: lr.subject ?? null });
      return res.redirect(303, redirect_to);
    }
    const token = csrf.issue(req, res);
    return page(
      res,
      200,
      "Sign out",
      html`<h1>Sign out?</h1>
        <p class="muted">You will be signed out of all applications that use this sign-in session.</p>
        <form method="post" action="${pub("/logout")}">
          <input type="hidden" name="_csrf" value="${token}">
          <input type="hidden" name="logout_challenge" value="${challenge}">
          <div class="row">
            <button class="btn" type="submit" name="decision" value="cancel">Stay signed in</button>
            <button class="btn btn-primary" type="submit" name="decision" value="logout">Sign out</button>
          </div>
        </form>`,
      lr.client?.client_name ? { name: lr.client.client_name } : undefined,
    );
  });

  r.post("/logout", async (req, res) => {
    const challenge = challengeOf(req.body?.logout_challenge);
    if (!challenge || !csrf.verify(req)) return errorPage(res, 403, "Request rejected", "Your session expired or the form was tampered with.");
    if (req.body?.decision !== "logout") {
      await hydra.rejectOAuth2LogoutRequest({ logoutChallenge: challenge });
      return page(res, 200, "Still signed in", html`<h1>You are still signed in</h1><p class="muted">You can close this window and return to the application.</p>`);
    }
    const lr = await hydra.getOAuth2LogoutRequest({ logoutChallenge: challenge });
    const { redirect_to } = await hydra.acceptOAuth2LogoutRequest({ logoutChallenge: challenge });
    api.event("LOGOUT", { clientId: lr.client?.client_id ?? null, subject: lr.subject ?? null });
    return res.redirect(303, redirect_to);
  });

  r.get("/logged-out", (_req, res) =>
    page(res, 200, "Signed out", html`<h1>You have been signed out</h1><p class="muted">You can close this window. Signing out here does not sign you out of your organisation's identity provider.</p>`),
  );

  // Hydra error page (urls.error). Values are attacker-controllable: escaped, length-limited.
  r.get("/error", (req, res) => {
    const err = typeof req.query.error === "string" ? req.query.error.slice(0, 80) : "unknown_error";
    const desc = typeof req.query.error_description === "string" ? req.query.error_description.slice(0, 300) : "";
    return page(res, 400, "Authentication error", html`<h1>Authentication error</h1><p class="muted">${desc || "The request could not be completed."}</p><p class="small muted">Error code: <code>${err}</code></p>`);
  });

  return r;
}
