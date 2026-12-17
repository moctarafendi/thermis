// The gate in front of every step that touches a login challenge, and the Hydra login decisions.
import type { OAuth2LoginRequest } from "@ory/hydra-client-fetch";
import type { LoginSessionContext } from "../domain/consent-session.js";
import { applicationRefusal } from "../domain/login-policy.js";
import { isGone } from "../infrastructure/hydra-admin.js";
import type { HydraAdminPort, LoginContext, ManagementApi } from "./ports.js";

export type AppInfo = { name?: string | null; logoUrl?: string | null };

export type GateResult =
  | { kind: "ok"; lr: OAuth2LoginRequest; ctx: Required<LoginContext> }
  /** Hydra no longer knows the challenge (expired or already used). */
  | { kind: "gone" }
  /** Refused in Hydra; show `message` with a link to `redirectTo`. */
  | { kind: "denied"; redirectTo: string; message: string; app?: AppInfo };

export class LoginGate {
  constructor(
    private readonly hydra: HydraAdminPort,
    private readonly api: ManagementApi,
  ) {}

  /** Loads the login request and checks the application policy (domain/login-policy). */
  async check(challenge: string): Promise<GateResult> {
    let lr: OAuth2LoginRequest;
    try {
      lr = await this.hydra.getOAuth2LoginRequest({ loginChallenge: challenge });
    } catch (err) {
      if (await isGone(err)) return { kind: "gone" };
      throw err;
    }
    const clientId = lr.client.client_id ?? null;
    const ctx = await this.api.loginContext(clientId ?? "");
    const refusal = applicationRefusal(ctx, lr.request_url);
    if (refusal) {
      const app = ctx.registered && ctx.application ? { name: ctx.application.name, logoUrl: ctx.application.logoUrl } : undefined;
      return {
        kind: "denied",
        ...(await this.deny(challenge, clientId, refusal.reason)),
        message: refusal.message,
        ...(app ? { app } : {}),
      };
    }
    return { kind: "ok", lr, ctx: ctx as Required<LoginContext> };
  }

  /** Rejects the login request in Hydra (access_denied) and records why. */
  async deny(challenge: string, clientId: string | null, reason: string): Promise<{ redirectTo: string }> {
    this.api.event("LOGIN_REJECTED", { clientId, reason });
    const { redirect_to } = await this.hydra.rejectOAuth2LoginRequest({
      loginChallenge: challenge,
      rejectOAuth2Request: { error: "access_denied", error_description: reason },
    });
    return { redirectTo: redirect_to };
  }

  /** Accepts the login in Hydra for `subject`; returns where to send the browser. */
  async accept(
    challenge: string,
    subject: string,
    ctx: LoginSessionContext,
    opts: { remember: boolean; rememberFor: number; amr: string[]; clientId: string | null },
  ): Promise<string> {
    const { redirect_to } = await this.hydra.acceptOAuth2LoginRequest({
      loginChallenge: challenge,
      acceptOAuth2LoginRequest: {
        subject,
        remember: opts.remember,
        remember_for: opts.remember ? opts.rememberFor : 0,
        ...(opts.amr.length ? { amr: opts.amr } : {}),
        context: ctx,
      },
    });
    this.api.event("LOGIN_SUCCESS", { clientId: opts.clientId, providerId: ctx.providerId, subject });
    return redirect_to;
  }
}
