// Shared HTTP helpers of the login, federation, consent and logout routes: pages, the login gate
// as HTTP, the login page itself, CSRF and the password-reset cookie.
import type { RateLimitStores } from "@thermis/server-kit";
import type { Request, Response } from "express";
import type { Logger } from "pino";
import { LoginGate, type AppInfo } from "../application/login-gate.js";
import type { HydraAdminPort, LoginContext, ManagementApi } from "../application/ports.js";
import type { Profile } from "../domain/federation.js";
import type { LoginSessionContext } from "../domain/consent-session.js";
import { domainCheckApplies, sessionDomainAllowed, usesHomeRealmDiscovery, type Providers } from "../domain/home-realm.js";
import type { AuthEnv } from "../env.js";
import { Csrf, MfaPendingStore, TransactionStore } from "./cookies.js";
import { publicPath, publicUrl } from "./public-path.js";
import { html, layout, type Raw } from "./views.js";

export interface FlowDeps {
  env: AuthEnv;
  hydra: HydraAdminPort;
  api: ManagementApi;
  logger: Logger;
  /** Shared rate-limit counters (RATE_LIMIT_STORE_URL); absent = per-process memory. */
  rateLimits?: RateLimitStores;
}

/** Store options for the rate limiter `name` (empty = in-memory counters). */
export const limitStore = (deps: { rateLimits?: RateLimitStores }, name: string) => deps.rateLimits?.options(name) ?? {};

// Hydra v26 challenges are encrypted, base64-encoded flow tokens (may include padding).
const CHALLENGE_RE = /^[A-Za-z0-9_.~+/=-]{10,8192}$/;
export const challengeOf = (v: unknown) => (typeof v === "string" && CHALLENGE_RE.test(v) ? v : null);

const TYPE_LABEL: Record<string, string> = {
  ENTRA_ID: "Microsoft Entra ID",
  AZURE_AD_B2C: "Azure AD B2C",
  ENTRA_EXTERNAL_ID: "Microsoft Entra External ID",
  GENERIC_OIDC: "OpenID Connect",
};

export type FlowKit = ReturnType<typeof createFlowKit>;

export function createFlowKit({ env, hydra, api, logger }: FlowDeps) {
  const csrf = new Csrf(env.secureCookies);
  const txStore = new TransactionStore(env.COOKIE_SECRET, env.secureCookies, env.FEDERATION_TRANSACTION_SECONDS);
  const mfaStore = new MfaPendingStore(env.COOKIE_SECRET, env.secureCookies);
  const gate = new LoginGate(hydra, api);
  // Routes are mounted at the root (the reverse proxy strips the public prefix), so every URL a browser
  // follows is built with `pub()`, which puts the prefix back (/auth/login, /auth/consent, ...).
  const pub = (path: string) => publicPath(env.basePath, path);
  const callbackUrl = (slug: string) => publicUrl(env.PUBLIC_URL, `/federation/callback/${slug}`);

  const page = (res: Response, status: number, title: string, body: Raw, app?: AppInfo) =>
    res
      .status(status)
      .type("html")
      .send(layout(title, body, { appName: app?.name ?? null, appLogo: app?.logoUrl ?? null, basePath: env.basePath }));

  const errorPage = (res: Response, status: number, title: string, message: string, retry?: string | null, app?: AppInfo) =>
    page(
      res,
      status,
      title,
      html`<h1>${title}</h1>
        <p class="muted">${message}</p>
        ${retry ? html`<a class="btn btn-primary" href="${retry}">Try again</a>` : ""}`,
      app,
    );

  const deniedPage = (res: Response, redirectTo: string, userMessage: string, app?: AppInfo) =>
    page(
      res,
      403,
      "Access denied",
      html`<h1>Access denied</h1>
        <p class="muted">${userMessage}</p>
        <a class="btn" href="${redirectTo}">Return to the application</a>`,
      app,
    );

  /**
   * The e-mail domain rule of SSO sessions and federation callbacks (`sessionDomainAllowed`): the
   * identity passes when any of its addresses passes (an Entra UPN and mail may differ). Asks the
   * API for the domain's provider only, never the upstream directory, and only for providers that
   * own e-mail domains. An identity without an address cannot be judged: it passes and is logged.
   */
  async function domainAllowed(providers: Providers, providerId: string, addresses: unknown[], log: Record<string, unknown>) {
    if (!domainCheckApplies(providers, providerId)) return true;
    const list = [...new Set(addresses.filter((a): a is string => typeof a === "string" && a.includes("@")))];
    if (!list.length) {
      logger.warn({ providerId, ...log }, "identity without e-mail: its domain cannot be checked");
      return true;
    }
    for (const address of list) {
      if (sessionDomainAllowed(await api.homeRealm(address, { lookup: false }), providers, providerId)) return true;
    }
    return false;
  }

  /** Rejects the login request in Hydra and shows the access-denied page with a way back. */
  async function deny(res: Response, challenge: string, clientId: string | null, reason: string, userMessage: string, app?: AppInfo) {
    const { redirectTo } = await gate.deny(challenge, clientId, reason);
    return deniedPage(res, redirectTo, userMessage, app);
  }

  /** The login gate as HTTP: answers itself (expired / denied) and returns null, or the checked request. */
  async function loginGate(_req: Request, res: Response, challenge: string) {
    const result = await gate.check(challenge);
    if (result.kind === "gone") {
      errorPage(
        res,
        410,
        "Sign-in expired",
        "This sign-in request has expired or was already used. Return to the application and start again.",
      );
      return null;
    }
    if (result.kind === "denied") {
      deniedPage(res, result.redirectTo, result.message, result.app);
      return null;
    }
    return { lr: result.lr, ctx: result.ctx };
  }

  async function acceptLogin(
    res: Response,
    challenge: string,
    subject: string,
    ctx: LoginSessionContext,
    remember: boolean,
    amr: string[],
    clientId: string | null,
  ) {
    const redirectTo = await gate.accept(challenge, subject, ctx, { remember, rememberFor: env.REMEMBER_LOGIN_SECONDS, amr, clientId });
    res.redirect(303, redirectTo);
  }

  /** Accepts the login of a verified local account: its Hydra subject, the local profile, then Hydra. */
  async function acceptLocal(
    res: Response,
    challenge: string,
    account: { id: string; email: string; displayName: string },
    providerId: string,
    remember: boolean,
    amr: string[],
    clientId: string | null,
  ) {
    const { subject } = await api.resolveIdentity({
      providerId,
      upstreamSubject: account.id,
      email: account.email,
      displayName: account.displayName,
    });
    const profile: Profile = {
      email: account.email,
      email_verified: true,
      name: account.displayName,
      preferred_username: account.email,
    };
    return acceptLogin(res, challenge, subject, { providerId, providerType: "LOCAL", profile }, remember, amr, clientId);
  }

  const federateHref = (challenge: string, slug: string) =>
    pub(`/login/federate?login_challenge=${encodeURIComponent(challenge)}&provider=${encodeURIComponent(slug)}`);

  /**
   * Sign-in page. Two layouts:
   *  - e-mail first (home-realm discovery) when a provider of the application owns an e-mail
   *    domain: one e-mail field with "Continue" and "Forgot password?", like the Duende page;
   *    `step: "password"` is its second step for local accounts;
   *  - otherwise one button per provider plus the local e-mail/password form.
   */
  function renderLogin(
    res: Response,
    req: Request,
    challenge: string,
    ctx: Required<LoginContext>,
    opts: { error?: string; email?: string; step?: "password"; local?: boolean } = {},
  ) {
    const { error, email = "" } = opts;
    const token = csrf.issue(req, res);
    const local = ctx.providers.find((p) => p.type === "LOCAL");
    const external = ctx.providers.filter((p) => p.type !== "LOCAL");
    const hrd = usesHomeRealmDiscovery(ctx.providers);
    const app = { name: ctx.application.name, logoUrl: ctx.application.logoUrl };
    const alert = error ? html`<div class="alert" role="alert">${error}</div>` : "";
    const providerButtons = (list: typeof external) =>
      list.length
        ? html`<div class="stack">
            ${list.map(
              (p) =>
                html`<a class="btn ${p.isDefault && !hrd ? "btn-primary" : ""}" href="${federateHref(challenge, p.slug)}"
                  >${p.label} <span class="provider-type">${TYPE_LABEL[p.type] ?? ""}</span></a
                >`,
            )}
          </div>`
        : "";

    const loginHref = pub(`/login?login_challenge=${encodeURIComponent(challenge)}`);

    if (hrd && opts.step === "password" && local) {
      const body = html` <h1>Sign in</h1>
        <p class="muted">Enter the password for <strong>${email}</strong>.</p>
        ${alert}
        <form method="post" action="${pub("/login/local")}" autocomplete="on">
          <input type="hidden" name="_csrf" value="${token}" />
          <input type="hidden" name="login_challenge" value="${challenge}" />
          <input type="hidden" name="step" value="password" />
          <input type="hidden" name="email" value="${email}" autocomplete="username" />
          <div class="field">
            <label for="password">Password</label
            ><input id="password" name="password" type="password" required autocomplete="current-password" autofocus />
          </div>
          <label class="check"><input type="checkbox" name="remember" value="1" /> Keep me signed in on this device</label>
          <button class="btn btn-primary" type="submit">${local.label}</button>
        </form>
        <p class="small"><a href="${loginHref}">Use a different e-mail address</a></p>`;
      return page(res, error ? 401 : 200, "Sign in", body, app);
    }

    // With an unknown-domain provider, unregistered e-mail domains no longer reach the local
    // password step: local accounts (administrators, break-glass) sign in through their own form.
    const localLink = hrd && local && ctx.providers.some((p) => p.unknownDomainFallback);

    if (localLink && opts.local) {
      const body = html` <h1>Sign in</h1>
        <p class="muted">Sign in with a local account.</p>
        ${alert}
        <form method="post" action="${pub("/login/local")}" autocomplete="on">
          <input type="hidden" name="_csrf" value="${token}" />
          <input type="hidden" name="login_challenge" value="${challenge}" />
          <input type="hidden" name="local" value="1" />
          <div class="field">
            <label for="email">E-mail</label
            ><input id="email" name="email" type="email" required autocomplete="username" value="${email}" ${email ? "" : "autofocus"} />
          </div>
          <div class="field">
            <label for="password">Password</label
            ><input id="password" name="password" type="password" required autocomplete="current-password" ${email ? "autofocus" : ""} />
          </div>
          <label class="check"><input type="checkbox" name="remember" value="1" /> Keep me signed in on this device</label>
          <button class="btn btn-primary" type="submit">${local.label}</button>
        </form>
        <p class="small"><a href="${loginHref}">Use your company e-mail address</a></p>`;
      return page(res, error ? 401 : 200, "Sign in", body, app);
    }

    if (hrd) {
      const others = external.filter((p) => !p.hasEmailDomains);
      // "Continue" comes first in the form so that pressing Enter signs in (the first
      // submit button is the implicit one), never "Forgot password".
      const body = html` <h1>Sign in</h1>
        <p class="muted">Use your company e-mail address.</p>
        ${alert}
        <form method="post" action="${pub("/login/identify")}" autocomplete="on">
          <input type="hidden" name="_csrf" value="${token}" />
          <input type="hidden" name="login_challenge" value="${challenge}" />
          <div class="field">
            <label for="email">E-mail</label
            ><input
              id="email"
              name="email"
              type="email"
              required
              autocomplete="username"
              inputmode="email"
              value="${email}"
              autofocus
              placeholder="name@company.co.id"
            />
          </div>
          <div class="stack">
            <button class="btn btn-primary" type="submit" name="action" value="login">Continue</button>
            <button class="btn" type="submit" name="action" value="forgot">Forgot password?</button>
          </div>
        </form>
        ${others.length
          ? html`<div class="divider">or</div>
              ${providerButtons(others)}`
          : ""}
        ${localLink
          ? html`<p class="small">
              <a href="${pub(`/login?login_challenge=${encodeURIComponent(challenge)}&local=1`)}">Sign in with a local account</a>
            </p>`
          : ""}`;
      return page(res, error ? 401 : 200, "Sign in", body, app);
    }

    const body = html` <h1>Sign in</h1>
      <p class="muted">Choose how you want to sign in.</p>
      ${alert} ${providerButtons(external)} ${local && external.length ? html`<div class="divider">or</div>` : ""}
      ${local
        ? html`<form method="post" action="${pub("/login/local")}" autocomplete="on">
            <input type="hidden" name="_csrf" value="${token}" />
            <input type="hidden" name="login_challenge" value="${challenge}" />
            <div class="field">
              <label for="email">E-mail</label
              ><input id="email" name="email" type="email" required autocomplete="username" value="${email}" ${email ? "" : "autofocus"} />
            </div>
            <div class="field">
              <label for="password">Password</label
              ><input id="password" name="password" type="password" required autocomplete="current-password" ${email ? "autofocus" : ""} />
            </div>
            <label class="check"><input type="checkbox" name="remember" value="1" /> Keep me signed in on this device</label>
            <button class="btn ${external.length ? "" : "btn-primary"}" type="submit">${local.label}</button>
          </form>`
        : ""}`;
    return page(res, error ? 401 : 200, "Sign in", body, app);
  }

  /** Remembers the login challenge while the user resets a password at Microsoft. */
  const resetCookie = `${env.secureCookies ? "__Host-" : ""}thermis_pwreset`;
  function startPasswordReset(res: Response, challenge: string, url: string) {
    res.cookie(resetCookie, challenge, {
      httpOnly: true,
      secure: env.secureCookies,
      sameSite: "lax",
      path: "/",
      maxAge: env.PASSWORD_RESET_SECONDS * 1000,
    });
    return res.redirect(303, url);
  }

  return {
    csrf,
    txStore,
    mfaStore,
    pub,
    callbackUrl,
    page,
    errorPage,
    deny,
    loginGate,
    acceptLogin,
    acceptLocal,
    federateHref,
    renderLogin,
    resetCookie,
    startPasswordReset,
    domainAllowed,
  };
}
