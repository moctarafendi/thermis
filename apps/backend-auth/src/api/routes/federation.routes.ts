// Sign-in at an upstream identity provider (Entra ID, B2C, External ID, generic OIDC) and its callback.
import { randomBytes } from "node:crypto";
import { Router } from "express";
import * as oidc from "openid-client";
import { normaliseEmail } from "@thermis/shared";
import { mapProfile, tenantAllowed, upstreamAddresses, upstreamSubject } from "../../domain/federation.js";
import { MESSAGES, isB2cForgotPassword } from "../../domain/home-realm.js";
import { relyingParty } from "../../infrastructure/upstream-oidc.js";
import { transactionUseId } from "../cookies.js";
import { challengeOf, type FlowDeps, type FlowKit } from "../flow-kit.js";
import { incomingCallbackUrl } from "../public-path.js";

export function federationRoutes({ env, api, logger }: FlowDeps, kit: FlowKit): Router {
  const r = Router();
  const { txStore, pub, callbackUrl, errorPage, deny, loginGate, acceptLogin, federateHref, startPasswordReset, domainAllowed } = kit;

  r.get("/login/federate", async (req, res) => {
    const challenge = challengeOf(req.query.login_challenge);
    const slug = typeof req.query.provider === "string" ? req.query.provider : "";
    if (!challenge || !/^[a-z0-9-]{1,50}$/.test(slug))
      return errorPage(res, 400, "Invalid request", "The sign-in request is missing or malformed.");
    const gate = await loginGate(req, res, challenge);
    if (!gate) return;
    const { lr, ctx } = gate;
    const assigned = ctx.providers.find((p) => p.slug === slug && p.type !== "LOCAL");
    if (!assigned)
      return deny(
        res,
        challenge,
        lr.client.client_id ?? null,
        "provider_not_allowed",
        "This sign-in method is not allowed for this application.",
        ctx.application,
      );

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
    const expired = () =>
      errorPage(
        res,
        400,
        "Sign-in expired",
        "We could not match this response to a sign-in in progress. Return to the application and start again.",
      );
    if (!tx || tx.provider !== slug) return expired();
    const retry = pub(`/login?login_challenge=${encodeURIComponent(tx.challenge)}`);
    // The transaction cookie is stateless: a recorded copy would decrypt until it expires. The first
    // callback marks the transaction used (in the management API's database, so every replica sees
    // it) and every later one is refused. Fails closed when the API cannot answer.
    let use: { firstUse: boolean };
    try {
      use = await api.consumeFederationTransaction(transactionUseId(tx.state), tx.expiresAt);
    } catch (err) {
      logger.error({ provider: slug, err: (err as Error).message }, "could not mark the federation transaction used");
      return errorPage(res, 503, "Sign-in unavailable", "Sign-in is temporarily unavailable. Please try again.", retry);
    }
    if (!use.firstUse) {
      logger.warn({ provider: slug }, "replayed federation transaction refused");
      api.event("LOGIN_REJECTED", { reason: "transaction_replayed" });
      return expired();
    }
    const provider = await api.provider(slug).catch(() => null);
    if (!provider?.oidc) return errorPage(res, 503, "Sign-in unavailable", "This sign-in method is currently unavailable.", retry);

    if (typeof req.query.error === "string") {
      const desc = typeof req.query.error_description === "string" ? req.query.error_description.slice(0, 200) : "";
      if (isB2cForgotPassword(provider.type, desc) && provider.passwordResetUrl) {
        return startPasswordReset(res, tx.challenge, provider.passwordResetUrl);
      }
      api.event("LOGIN_FAILURE", { providerId: provider.id, reason: `upstream:${req.query.error.slice(0, 50)}` });
      logger.info({ provider: slug, error: req.query.error, desc }, "upstream identity provider returned an error");
      return errorPage(
        res,
        401,
        "Authentication error",
        req.query.error === "access_denied"
          ? "Sign-in was cancelled or denied by the identity provider."
          : `${provider.name} could not complete the sign-in.`,
        retry,
      );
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
      logger.warn(
        { provider: slug, err: (err as Error).message, code: (err as { code?: string }).code },
        "upstream token validation failed",
      );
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
      return deny(
        res,
        tx.challenge,
        clientId,
        "provider_not_allowed",
        "This sign-in method is not allowed for this application.",
        gate.ctx.application,
      );
    }
    const profile = mapProfile(provider, claims as Record<string, unknown>);
    // The provider may answer with a different account than the one typed (for example it reused a
    // browser session left over from someone else). Ask it to re-authenticate once, then give up.
    if (
      tx.expectedEmail &&
      profile.email &&
      !upstreamAddresses(provider, claims as Record<string, unknown>, profile.email).has(tx.expectedEmail)
    ) {
      api.event("LOGIN_REJECTED", { clientId, providerId: provider.id, reason: tx.forced ? "account_mismatch" : "account_mismatch_retry" });
      if (!tx.forced) {
        return res.redirect(303, `${federateHref(tx.challenge, slug)}&login_hint=${encodeURIComponent(tx.expectedEmail)}&force=1`);
      }
      return deny(
        res,
        tx.challenge,
        clientId,
        "account_mismatch",
        `You entered ${tx.expectedEmail} but signed in as a different account. Start again and sign in with the address you entered.`,
        gate.ctx.application,
      );
    }
    // Same e-mail domain rule as the e-mail-first page and SSO sessions: closes the shortcut of
    // typing /login/federate?provider=<b2c> for an address this application would not send there.
    // Judged after the account-mismatch retry; a typed address the account answers to is the one the
    // e-mail-first page routed here, otherwise every address the account is known by.
    const addresses = tx.expectedEmail
      ? [tx.expectedEmail]
      : [...upstreamAddresses(provider, claims as Record<string, unknown>, profile.email), profile.preferred_username];
    if (!(await domainAllowed(gate.ctx.providers, provider.id, addresses, { provider: slug }))) {
      return deny(res, tx.challenge, clientId, "email_domain_not_allowed", MESSAGES.invalidDomain, gate.ctx.application);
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

  return r;
}
