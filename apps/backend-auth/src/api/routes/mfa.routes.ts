// Second step of a local sign-in: enrolment of an authenticator app, the code of an enrolled one and
// the recovery codes. The password step (POST /login/local) leaves a short-lived cookie that these
// routes require; the login is only accepted in Hydra from here.
import { Router, type Request, type Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import qrcode from "qrcode-generator";
import type { MfaPending } from "../cookies.js";
import { challengeOf, limitStore, type FlowDeps, type FlowKit } from "../flow-kit.js";
import { html, type Raw } from "../views.js";

const WRONG_CODE = "That code is not valid. Try again.";
const LOCKED = "This account is temporarily locked after repeated failed attempts. Try again later.";
const TOO_LONG = "Your sign-in took too long. Enter your password again.";
const ALREADY_ENABLED =
  "Two-step verification is already set up. If you did not save the recovery codes, ask an administrator to reset two-step verification.";
const LOW_RECOVERY_CODES = 3;

/** The code as typed: spaces ignored, bounded by what the management API accepts (32 characters). */
const codeOf = (v: unknown) =>
  String(v ?? "")
    .replace(/\s+/g, "")
    .slice(0, 32);

/** Authenticator secrets are easier to type in groups of four. */
const groups = (secret: string) => secret.replace(/\s+/g, "").replace(/(.{4})(?=.)/g, "$1 ");

function qrImage(otpauthUri: string): Raw {
  const qr = qrcode(0, "M");
  qr.addData(otpauthUri);
  qr.make();
  const svg = qr.createSvgTag({ cellSize: 4, margin: 2 });
  return html`<img class="qr" alt="QR code" src="data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}" />`;
}

export function mfaRoutes(deps: FlowDeps, kit: FlowKit) {
  const { env, api } = deps;
  const r = Router();
  const { csrf, mfaStore, pub, page, errorPage, loginGate, acceptLocal, renderLogin } = kit;

  const limiter = rateLimit({
    ...limitStore(deps, "login-mfa"),
    windowMs: env.LOCAL_LOGIN_RATE_LIMIT_WINDOW_SECONDS * 1000,
    limit: env.LOCAL_LOGIN_RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
    handler: (_req, res) =>
      errorPage(res, 429, "Too many attempts", "Too many sign-in attempts from this network. Wait a few minutes and try again."),
  });

  const rejected = (res: Response) =>
    errorPage(res, 403, "Request rejected", "Your session expired or the form was tampered with. Return to the application and try again.");
  const mfaHref = (challenge: string) => pub(`/login/mfa?login_challenge=${encodeURIComponent(challenge)}`);

  /**
   * Common checks: challenge, CSRF (POST), the login gate, and the pending cookie of this very
   * challenge. Answers itself (error, expired, back to the password page) and returns null, or the checked step.
   */
  async function guard(req: Request, res: Response, method: "GET" | "POST") {
    const source = method === "GET" ? req.query : req.body;
    const challenge = challengeOf(source?.login_challenge);
    if (!challenge) {
      if (method === "POST") rejected(res);
      else errorPage(res, 400, "Invalid request", "The sign-in request is missing or malformed.");
      return null;
    }
    if (method === "POST" && !csrf.verify(req)) {
      rejected(res);
      return null;
    }
    const gate = await loginGate(req, res, challenge);
    if (!gate) return null;
    const { lr, ctx } = gate;
    const pending = await mfaStore.read(req);
    if (!pending || pending.challenge !== challenge) {
      mfaStore.clear(res);
      renderLogin(res, req, challenge, ctx, { error: TOO_LONG });
      return null;
    }
    return { challenge, pending, ctx, clientId: lr.client.client_id ?? null };
  }

  const failure = (clientId: string | null, pending: MfaPending, reason: string) =>
    api.event("LOGIN_FAILURE", { clientId, providerId: pending.providerId, reason });

  const codeForm = (req: Request, res: Response, challenge: string, action: string, button: string, recovery = false) => {
    const token = csrf.issue(req, res);
    return html`<form method="post" action="${pub(action)}" autocomplete="off">
      <input type="hidden" name="_csrf" value="${token}" />
      <input type="hidden" name="login_challenge" value="${challenge}" />
      <div class="field">
        <label for="code">${recovery ? "Recovery code" : "6-digit code"}</label>
        ${recovery
          ? html`<input id="code" name="code" type="text" required autocomplete="off" autofocus />`
          : html`<input
              id="code"
              name="code"
              type="text"
              required
              inputmode="numeric"
              autocomplete="one-time-code"
              maxlength="7"
              pattern="[0-9 ]*"
              autofocus
            />`}
      </div>
      <button class="btn btn-primary" type="submit">${button}</button>
    </form>`;
  };

  const alertOf = (error?: string) => (error ? html`<div class="alert" role="alert">${error}</div>` : "");

  async function enrollPage(req: Request, res: Response, step: NonNullable<Awaited<ReturnType<typeof guard>>>, error?: string) {
    const enrolment = await api.mfaEnroll(step.pending.accountId);
    if (!enrolment) return alreadyEnabled(req, res, step);
    const { secret, otpauthUri } = enrolment;
    return page(
      res,
      error ? 401 : 200,
      "Set up two-step verification",
      html`<h1>Set up two-step verification</h1>
        <p class="muted">Scan the QR code with an authenticator app, then enter the 6-digit code it shows.</p>
        ${alertOf(error)} ${qrImage(otpauthUri)}
        <p class="muted small">Cannot scan it? Enter this key in your app:</p>
        <code class="secret">${groups(secret)}</code>
        ${codeForm(req, res, step.challenge, "/login/mfa/enroll", "Activate")}`,
      step.ctx.application,
    );
  }

  function verifyPage(
    req: Request,
    res: Response,
    step: NonNullable<Awaited<ReturnType<typeof guard>>>,
    error?: string,
    status = error ? 401 : 200,
  ) {
    return page(
      res,
      status,
      "Two-step verification",
      html`<h1>Two-step verification</h1>
        <p class="muted">Enter the 6-digit code from your authenticator app.</p>
        ${alertOf(error)} ${codeForm(req, res, step.challenge, "/login/mfa/verify", "Continue")}
        <p class="small">
          <a href="${pub(`/login/mfa/recovery?login_challenge=${encodeURIComponent(step.challenge)}`)}">Use a recovery code</a>
        </p>`,
      step.ctx.application,
    );
  }

  function recoveryPage(req: Request, res: Response, step: NonNullable<Awaited<ReturnType<typeof guard>>>, error?: string) {
    return page(
      res,
      error ? 401 : 200,
      "Two-step verification",
      html`<h1>Two-step verification</h1>
        <p class="muted">Enter one of your recovery codes. Each code works once.</p>
        ${alertOf(error)} ${codeForm(req, res, step.challenge, "/login/mfa/recovery", "Continue", true)}
        <p class="small"><a href="${mfaHref(step.challenge)}">Use your authenticator app instead</a></p>`,
      step.ctx.application,
    );
  }

  /** The page after which the user continues: recovery codes (once), a low-codes warning or just a button. */
  function continuePage(
    req: Request,
    res: Response,
    step: NonNullable<Awaited<ReturnType<typeof guard>>>,
    title: string,
    content: Raw,
    button: string,
  ) {
    const token = csrf.issue(req, res);
    return page(
      res,
      200,
      title,
      html`<h1>${title}</h1>
        ${content}
        <form method="post" action="${pub("/login/mfa/continue")}">
          <input type="hidden" name="_csrf" value="${token}" />
          <input type="hidden" name="login_challenge" value="${step.challenge}" />
          <button class="btn btn-primary" type="submit">${button}</button>
        </form>`,
      step.ctx.application,
    );
  }

  const lockedOrWrong = (reason: string) => (reason === "locked" ? LOCKED : WRONG_CODE);

  /**
   * TOTP turned out to be on already (a double submit of "Activate", or enrolment finished in another
   * tab): not a failure. The pending sign-in moves on to the code step.
   */
  async function alreadyEnabled(req: Request, res: Response, step: NonNullable<Awaited<ReturnType<typeof guard>>>) {
    const pending: MfaPending = { ...step.pending, stage: "verify" };
    await mfaStore.save(res, pending);
    return verifyPage(req, res, { ...step, pending }, ALREADY_ENABLED, 200);
  }

  r.get("/login/mfa", async (req, res) => {
    const step = await guard(req, res, "GET");
    if (!step) return;
    switch (step.pending.stage) {
      case "enroll":
        return enrollPage(req, res, step);
      case "verify":
        return verifyPage(req, res, step);
      default:
        // The recovery codes are shown only once, right after activation.
        return continuePage(
          req,
          res,
          step,
          "Save your recovery codes",
          html`<p class="muted">Your recovery codes were shown on the previous page.</p>`,
          "I have saved these codes",
        );
    }
  });

  r.post("/login/mfa/enroll", limiter, async (req, res) => {
    const step = await guard(req, res, "POST");
    if (!step) return;
    if (step.pending.stage !== "enroll") return res.redirect(303, mfaHref(step.challenge));
    const result = await api.mfaConfirm(step.pending.accountId, codeOf(req.body?.code));
    if (!result.ok) {
      if (result.reason === "already_enabled") return alreadyEnabled(req, res, step);
      failure(step.clientId, step.pending, result.reason === "locked" ? "mfa_locked" : "mfa_invalid_code");
      return enrollPage(req, res, step, lockedOrWrong(result.reason));
    }
    await mfaStore.save(res, { ...step.pending, stage: "codes_shown" });
    return continuePage(
      req,
      res,
      step,
      "Save your recovery codes",
      html`<p class="muted">
          Each code works once if you lose access to your authenticator app. They are shown only now: store them somewhere safe.
        </p>
        <ul class="recovery-codes">
          ${result.recoveryCodes.map((c) => html`<li>${c}</li>`)}
        </ul>`,
      "I have saved these codes",
    );
  });

  r.post("/login/mfa/verify", limiter, async (req, res) => {
    const step = await guard(req, res, "POST");
    if (!step) return;
    if (step.pending.stage !== "verify") return res.redirect(303, mfaHref(step.challenge));
    const result = await api.mfaVerify(step.pending.accountId, codeOf(req.body?.code));
    if (!result.ok) {
      if (result.reason === "not_enrolled") {
        await mfaStore.save(res, { ...step.pending, stage: "enroll" });
        return res.redirect(303, mfaHref(step.challenge));
      }
      failure(step.clientId, step.pending, result.reason === "locked" ? "mfa_locked" : "mfa_invalid_code");
      return verifyPage(req, res, step, lockedOrWrong(result.reason));
    }
    return finish(res, step);
  });

  r.get("/login/mfa/recovery", async (req, res) => {
    const step = await guard(req, res, "GET");
    if (!step) return;
    if (step.pending.stage !== "verify") return res.redirect(303, mfaHref(step.challenge));
    return recoveryPage(req, res, step);
  });

  r.post("/login/mfa/recovery", limiter, async (req, res) => {
    const step = await guard(req, res, "POST");
    if (!step) return;
    if (step.pending.stage !== "verify") return res.redirect(303, mfaHref(step.challenge));
    const result = await api.mfaRecover(step.pending.accountId, codeOf(req.body?.code));
    if (!result.ok) {
      if (result.reason === "not_enrolled") {
        await mfaStore.save(res, { ...step.pending, stage: "enroll" });
        return res.redirect(303, mfaHref(step.challenge));
      }
      failure(step.clientId, step.pending, result.reason === "locked" ? "mfa_locked" : "mfa_recovery_invalid");
      return recoveryPage(req, res, step, lockedOrWrong(result.reason));
    }
    if (result.remaining > LOW_RECOVERY_CODES) return finish(res, step);
    // Few codes left: say so before continuing. The code was accepted, so only "continue" remains.
    await mfaStore.save(res, { ...step.pending, stage: "codes_shown" });
    return continuePage(
      req,
      res,
      step,
      "Recovery code accepted",
      html`<div class="alert" role="alert">
        You have ${result.remaining} recovery codes left. Ask an administrator to reset two-step verification to get new ones.
      </div>`,
      "Continue",
    );
  });

  r.post("/login/mfa/continue", limiter, async (req, res) => {
    const step = await guard(req, res, "POST");
    if (!step) return;
    if (step.pending.stage !== "codes_shown") return res.redirect(303, mfaHref(step.challenge));
    return finish(res, step);
  });

  /** Both steps passed: the pending cookie is spent and Hydra accepts the login with amr pwd + otp. */
  function finish(res: Response, step: NonNullable<Awaited<ReturnType<typeof guard>>>) {
    const { pending, challenge, clientId } = step;
    mfaStore.clear(res);
    return acceptLocal(
      res,
      challenge,
      { id: pending.accountId, email: pending.email, displayName: pending.displayName },
      pending.providerId,
      pending.remember,
      ["pwd", "otp"],
      clientId,
    );
  }

  return r;
}
