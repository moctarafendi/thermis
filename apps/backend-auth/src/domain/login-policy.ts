// Which applications may sign users in (pure). Checked on every step that touches a login challenge.
import type { LoginContext } from "../application/ports.js";

export interface Refusal {
  /** Recorded in the auth event and sent to Hydra as error_description. */
  reason: string;
  /** Shown to the user. */
  message: string;
}

/**
 * The client must be a registered, active Thermis application and satisfy its PKCE policy
 * (S256 code challenge in the original authorization request). Returns null when it may proceed.
 */
export function applicationRefusal(ctx: LoginContext, requestUrl: string): Refusal | null {
  if (!ctx.registered || !ctx.application)
    return { reason: "application_not_registered", message: "This application is not registered with the identity platform." };
  if (ctx.application.status !== "ACTIVE")
    return { reason: "application_disabled", message: "This application has been disabled by an administrator." };
  if (ctx.application.requirePkce) {
    const url = new URL(requestUrl);
    if (!url.searchParams.get("code_challenge") || url.searchParams.get("code_challenge_method") !== "S256") {
      return { reason: "pkce_required", message: "This application must use PKCE (S256) to sign users in." };
    }
  }
  return null;
}
