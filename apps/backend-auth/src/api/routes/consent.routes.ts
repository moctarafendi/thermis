// Consent: which scopes the user lets the application use (claims built in domain/consent-session).
import { Router } from "express";
import { buildSession, type LoginSessionContext } from "../../domain/consent-session.js";
import { isGone } from "../../infrastructure/hydra-admin.js";
import { challengeOf, type FlowDeps, type FlowKit } from "../flow-kit.js";
import { html } from "../views.js";

export function consentRoutes({ env, hydra, api }: FlowDeps, kit: FlowKit): Router {
  const r = Router();
  const { csrf, pub, page, errorPage } = kit;

  r.get("/consent", async (req, res) => {
    const challenge = challengeOf(req.query.consent_challenge);
    if (!challenge) return errorPage(res, 400, "Invalid request", "The consent request is missing or malformed.");
    let cr;
    try {
      cr = await hydra.getOAuth2ConsentRequest({ consentChallenge: challenge });
    } catch (err) {
      if (await isGone(err))
        return errorPage(res, 410, "Request expired", "This request has expired. Return to the application and start again.");
      throw err;
    }
    const clientId = cr.client?.client_id ?? null;
    const ctx = await api.consentContext(clientId ?? "");
    if (!ctx.registered || ctx.application?.status !== "ACTIVE") {
      const { redirect_to } = await hydra.rejectOAuth2ConsentRequest({
        consentChallenge: challenge,
        rejectOAuth2Request: { error: "access_denied", error_description: "application_disabled" },
      });
      return res.redirect(303, redirect_to);
    }
    const requested = cr.requested_scope ?? [];
    const audience = cr.requested_access_token_audience ?? [];
    const login = (cr.context ?? null) as LoginSessionContext | null;

    if (cr.skip || cr.client?.skip_consent) {
      const { redirect_to } = await hydra.acceptOAuth2ConsentRequest({
        consentChallenge: challenge,
        // Re-accepting a remembered (skip) consent keeps the existing remembered session.
        acceptOAuth2ConsentRequest: {
          grant_scope: requested,
          grant_access_token_audience: audience,
          remember: false,
          session: buildSession(requested, ctx, login),
        },
      });
      api.event("CONSENT_GRANTED", { clientId, subject: cr.subject ?? null, reason: cr.skip ? "remembered" : "first_party" });
      return res.redirect(303, redirect_to);
    }

    const token = csrf.issue(req, res);
    const visible = (ctx.scopes ?? []).filter((s) => requested.includes(s.name) && s.showInConsent);
    const unknown = requested.filter((s) => !(ctx.scopes ?? []).some((x) => x.name === s));
    const body = html` <h1>Allow access?</h1>
      <p class="muted"><strong>${ctx.application!.name}</strong> is requesting permission to:</p>
      <ul class="scopes">
        ${visible.map(
          (s) =>
            html`<li>
              <div class="name">${s.displayName}</div>
              ${s.description ? html`<div class="muted small">${s.description}${s.apiResource ? html` · ${s.apiResource}` : ""}</div>` : ""}
            </li>`,
        )}
        ${unknown.map(
          (s) =>
            html`<li>
              <div class="name"><code>${s}</code></div>
            </li>`,
        )}
        ${visible.length + unknown.length === 0 ? html`<li><div class="name">Confirm your identity</div></li>` : ""}
      </ul>
      ${login?.profile?.email ? html`<p class="muted small">Signed in as ${login.profile.email}</p>` : ""}
      <form method="post" action="${pub("/consent")}">
        <input type="hidden" name="_csrf" value="${token}" />
        <input type="hidden" name="consent_challenge" value="${challenge}" />
        <label class="check"><input type="checkbox" name="remember" value="1" checked /> Remember this decision</label>
        <div class="row">
          <button class="btn" type="submit" name="decision" value="deny">Deny</button>
          <button class="btn btn-primary" type="submit" name="decision" value="allow">Allow</button>
        </div>
      </form>`;
    return page(res, 200, "Consent", body, ctx.application);
  });

  r.post("/consent", async (req, res) => {
    const challenge = challengeOf(req.body?.consent_challenge);
    if (!challenge || !csrf.verify(req))
      return errorPage(res, 403, "Request rejected", "Your session expired or the form was tampered with.");
    const cr = await hydra.getOAuth2ConsentRequest({ consentChallenge: challenge });
    const clientId = cr.client?.client_id ?? null;
    if (req.body?.decision !== "allow") {
      const { redirect_to } = await hydra.rejectOAuth2ConsentRequest({
        consentChallenge: challenge,
        rejectOAuth2Request: { error: "access_denied", error_description: "The user denied the request" },
      });
      api.event("CONSENT_DENIED", { clientId, subject: cr.subject ?? null });
      return res.redirect(303, redirect_to);
    }
    const ctx = await api.consentContext(clientId ?? "");
    if (!ctx.registered || ctx.application?.status !== "ACTIVE")
      return errorPage(res, 403, "Access denied", "This application has been disabled by an administrator.");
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

  return r;
}
