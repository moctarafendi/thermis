// What goes into the tokens after consent (pure).
import type { ConsentContext } from "../application/ports.js";
import type { Profile } from "./federation.js";

/** Context handed from login acceptance to the consent step (stored by Hydra). */
export interface LoginSessionContext {
  providerId: string;
  providerType: string;
  profile: Profile;
}

/**
 * Claims of the session Hydra puts into the tokens:
 *  - ID token: the profile claims of every granted IDENTITY scope;
 *  - the application's claims: STATIC values or USER_CLAIM values from the profile, to the ID
 *    token, the access token or both (missing values are skipped);
 *  - access token `idp`: the type of provider the user signed in with.
 */
export function buildSession(granted: string[], ctx: ConsentContext, login: LoginSessionContext | null) {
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
