// Sign-in: the login page, local accounts, e-mail first (home-realm discovery) and the return from
// a password reset.
import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import type { LoginSessionContext } from "../../domain/consent-session.js";
import type { Profile } from "../../domain/federation.js";
import { MESSAGES, decideHomeRealm } from "../../domain/home-realm.js";
import { reauthenticationUrl } from "../../domain/reauth.js";
import { challengeOf, limitStore, type FlowDeps, type FlowKit } from "../flow-kit.js";
import { html } from "../views.js";

export function loginRoutes(deps: FlowDeps, kit: FlowKit): Router {
  const { env, hydra, api } = deps;
  const r = Router();
  const {
    csrf,
    pub,
    page,
    errorPage,
    deny,
    loginGate,
    acceptLocal,
    mfaStore,
    federateHref,
    renderLogin,
    resetCookie,
    startPasswordReset,
    domainAllowed,
  } = kit;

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
        return deny(
          res,
          challenge,
          clientId,
          "provider_not_allowed",
          "Your current session was established with a sign-in method that this application does not accept. Sign out and sign in again.",
          ctx.application,
        );
      }
      // The e-mail domain must also lead to this provider in this application (a vendor who came
      // in through another application's unknown-domain provider is not let in here).
      const sessionProfile = (known?.profile ?? {}) as Profile;
      if (
        known &&
        !(await domainAllowed(ctx.providers, known.providerId, [sessionProfile.email, sessionProfile.preferred_username], {
          subject: lr.subject,
        }))
      ) {
        const again = reauthenticationUrl(lr.request_url);
        if (again) {
          api.event("LOGIN_REJECTED", { clientId, providerId: known.providerId, reason: "session_domain_not_allowed_reauth" });
          return res.redirect(303, again);
        }
        return deny(res, challenge, clientId, "session_domain_not_allowed", MESSAGES.invalidDomain, ctx.application);
      }
      // A local account that must use two-step verification but has not set it up yet (for example
      // a session created before the feature existed) cannot ride on the SSO session: it has to sign
      // in again with its password, which leads into enrolment.
      if (known?.providerType === "LOCAL" && known.mfaRequired && !known.mfaEnrolled) {
        const again = reauthenticationUrl(lr.request_url);
        if (again) {
          api.event("LOGIN_REJECTED", { clientId, providerId: known.providerId, reason: "mfa_enrollment_required_reauth" });
          return res.redirect(303, again);
        }
        return deny(
          res,
          challenge,
          clientId,
          "mfa_enrollment_required",
          "Two-step verification must be set up. Sign in again with your password.",
          ctx.application,
        );
      }
      // Carry the profile over so this application's id_token gets the same claims as the first one.
      const context: LoginSessionContext | undefined = known
        ? { providerId: known.providerId, providerType: known.providerType, profile: known.profile as Profile }
        : undefined;
      const { redirect_to } = await hydra.acceptOAuth2LoginRequest({
        loginChallenge: challenge,
        acceptOAuth2LoginRequest: { subject: lr.subject, ...(context ? { context } : {}) },
      });
      api.event("LOGIN_SUCCESS", { clientId, subject: lr.subject, reason: "sso_session" });
      return res.redirect(303, redirect_to);
    }

    if (ctx.providers.length === 0) {
      return deny(
        res,
        challenge,
        clientId,
        "no_identity_provider",
        "No sign-in method is configured for this application.",
        ctx.application,
      );
    }
    const only = ctx.providers.length === 1 ? ctx.providers[0]! : null;
    if (only && only.type !== "LOCAL" && !only.hasEmailDomains) {
      return res.redirect(303, federateHref(challenge, only.slug));
    }
    return renderLogin(res, req, challenge, ctx, { local: req.query.local === "1" });
  });

  const localLimiter = rateLimit({
    ...limitStore(deps, "login-local"),
    windowMs: env.LOCAL_LOGIN_RATE_LIMIT_WINDOW_SECONDS * 1000,
    limit: env.LOCAL_LOGIN_RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
    handler: (_req, res) =>
      errorPage(res, 429, "Too many attempts", "Too many sign-in attempts from this network. Wait a few minutes and try again."),
  });

  r.post("/login/local", localLimiter, async (req, res) => {
    const challenge = challengeOf(req.body?.login_challenge);
    if (!challenge || !csrf.verify(req))
      return errorPage(
        res,
        403,
        "Request rejected",
        "Your session expired or the form was tampered with. Return to the application and try again.",
      );
    const gate = await loginGate(req, res, challenge);
    if (!gate) return;
    const { lr, ctx } = gate;
    const clientId = lr.client.client_id ?? null;
    const local = ctx.providers.find((p) => p.type === "LOCAL");
    if (!local)
      return deny(
        res,
        challenge,
        clientId,
        "provider_not_allowed",
        "Local accounts are not allowed for this application.",
        ctx.application,
      );

    const email = String(req.body?.email ?? "")
      .trim()
      .slice(0, 320);
    const password = String(req.body?.password ?? "").slice(0, 1024);
    const result = await api.verifyLocal(email, password);
    if (!result.ok || !result.account) {
      api.event("LOGIN_FAILURE", { clientId, providerId: local.id, reason: result.reason ?? "invalid_credentials" });
      const message =
        result.reason === "locked"
          ? "This account is temporarily locked after repeated failed attempts. Try again later."
          : "Incorrect e-mail or password.";
      return renderLogin(res, req, challenge, ctx, {
        error: message,
        email,
        ...(req.body?.step === "password" ? { step: "password" as const } : {}),
        local: req.body?.local === "1",
      });
    }
    const remember = req.body?.remember === "1";
    if (result.mfa === "enroll" || result.mfa === "verify") {
      // The password alone does not sign in: a second step follows, remembered in a short-lived cookie.
      await mfaStore.save(res, {
        challenge,
        accountId: result.account.id,
        email: result.account.email,
        displayName: result.account.displayName,
        providerId: local.id,
        remember,
        stage: result.mfa,
      });
      return res.redirect(303, pub(`/login/mfa?login_challenge=${encodeURIComponent(challenge)}`));
    }
    return acceptLocal(res, challenge, result.account, local.id, remember, ["pwd"], clientId);
  });

  // Each attempt can query Microsoft Graph and reveals whether a domain is registered:
  // throttle per client address.
  const identifyLimiter = rateLimit({
    ...limitStore(deps, "login-identify"),
    windowMs: env.IDENTIFY_RATE_LIMIT_WINDOW_SECONDS * 1000,
    limit: env.IDENTIFY_RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
    handler: (_req, res) =>
      errorPage(res, 429, "Too many attempts", "Too many sign-in attempts from this network. Wait a few minutes and try again."),
  });

  r.post("/login/identify", identifyLimiter, async (req, res) => {
    const challenge = challengeOf(req.body?.login_challenge);
    if (!challenge || !csrf.verify(req))
      return errorPage(
        res,
        403,
        "Request rejected",
        "Your session expired or the form was tampered with. Return to the application and try again.",
      );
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
    return page(
      res,
      200,
      "Password updated",
      html`<h1>Password reset finished</h1>
        <p class="muted">Return to the application and sign in with your new password.</p>`,
    );
  });

  return r;
}
