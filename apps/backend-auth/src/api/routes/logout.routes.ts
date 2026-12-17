// Sign-out (Hydra logout requests), the signed-out page and Hydra's error page.
import { Router } from "express";
import { isGone } from "../../infrastructure/hydra-admin.js";
import { challengeOf, type FlowDeps, type FlowKit } from "../flow-kit.js";
import { html } from "../views.js";

export function logoutRoutes({ hydra, api }: FlowDeps, kit: FlowKit): Router {
  const r = Router();
  const { csrf, pub, page, errorPage } = kit;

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
          <input type="hidden" name="_csrf" value="${token}" />
          <input type="hidden" name="logout_challenge" value="${challenge}" />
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
    if (!challenge || !csrf.verify(req))
      return errorPage(res, 403, "Request rejected", "Your session expired or the form was tampered with.");
    if (req.body?.decision !== "logout") {
      await hydra.rejectOAuth2LogoutRequest({ logoutChallenge: challenge });
      return page(
        res,
        200,
        "Still signed in",
        html`<h1>You are still signed in</h1>
          <p class="muted">You can close this window and return to the application.</p>`,
      );
    }
    const lr = await hydra.getOAuth2LogoutRequest({ logoutChallenge: challenge });
    const { redirect_to } = await hydra.acceptOAuth2LogoutRequest({ logoutChallenge: challenge });
    api.event("LOGOUT", { clientId: lr.client?.client_id ?? null, subject: lr.subject ?? null });
    return res.redirect(303, redirect_to);
  });

  r.get("/logged-out", (_req, res) =>
    page(
      res,
      200,
      "Signed out",
      html`<h1>You have been signed out</h1>
        <p class="muted">You can close this window. Signing out here does not sign you out of your organisation's identity provider.</p>`,
    ),
  );

  // Hydra error page (urls.error). Values are attacker-controllable: escaped, length-limited.
  r.get("/error", (req, res) => {
    const err = typeof req.query.error === "string" ? req.query.error.slice(0, 80) : "unknown_error";
    const desc = typeof req.query.error_description === "string" ? req.query.error_description.slice(0, 300) : "";
    return page(
      res,
      400,
      "Authentication error",
      html`<h1>Authentication error</h1>
        <p class="muted">${desc || "The request could not be completed."}</p>
        <p class="small muted">Error code: <code>${err}</code></p>`,
    );
  });

  return r;
}
