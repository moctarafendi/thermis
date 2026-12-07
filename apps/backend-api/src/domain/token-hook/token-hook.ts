// Hydra token hook (≈ Thermis.Domain/TokenHook): what Thermis adds to, or refuses for, every token
// Hydra is about to issue. Pure function; the policy is loaded (and cached) by the caller.

/** What the token hook needs to know about the application of a client. */
export interface ClientPolicy {
  applicationId: string;
  status: string;
  /** Permission names, sorted. */
  permissions: string[];
  /** STATIC claims of the application. */
  staticClaims: { claimName: string; value: string; target: string }[];
}

export interface HookSession {
  /** Extra claims of the access token Hydra already has. */
  accessExtra: Record<string, unknown>;
  /** `ext` claims of the ID token. */
  idTokenExt: Record<string, unknown>;
}

export type TokenHookDecision =
  /** Application disabled: Hydra must not issue the token. */
  | { kind: "deny" }
  /** Client unknown to Thermis (e.g. created directly in Hydra): issue unchanged. */
  | { kind: "unchanged" }
  /** Issue with these session claims. */
  | { kind: "claims"; accessToken: Record<string, unknown>; idToken: Record<string, unknown> };

/**
 * Permissions go into every access token. Static claims of user flows are applied by the consent
 * app; client_credentials never passes through consent, so its static claims are added here
 * (except those meant for the ID token only).
 */
export function decideToken(policy: ClientPolicy | null, grantType: string, session: HookSession): TokenHookDecision {
  if (policy && policy.status !== "ACTIVE") return { kind: "deny" };
  if (!policy) return { kind: "unchanged" };
  const accessToken: Record<string, unknown> = { ...session.accessExtra };
  if (policy.permissions.length) accessToken.permissions = policy.permissions;
  if (grantType === "client_credentials") {
    for (const c of policy.staticClaims) if (c.target !== "ID_TOKEN") accessToken[c.claimName] = c.value;
  }
  return { kind: "claims", accessToken, idToken: { ...session.idTokenExt } };
}
