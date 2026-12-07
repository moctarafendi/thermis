// Administrator sign-in rules (≈ Thermis.Domain/Auth). The portal is an OAuth client of Hydra
// (dogfooding); these pure functions decide what a sign-in may do. No I/O here.

/** A started sign-in (state → PKCE verifier, nonce, where to go afterwards). Single use. */
export interface LoginTransaction {
  /** The OAuth `state` value. */
  id: string;
  codeVerifier: string;
  nonce: string;
  returnTo: string;
  expiresAt: Date;
}

export const LOGIN_TRANSACTION_TTL_MS = 10 * 60_000;

/** Only a same-site path outside the API is accepted as the page to return to; anything else is "/". */
export function safeReturnTo(value: unknown): string {
  return typeof value === "string" && /^\/(?!\/)[A-Za-z0-9\-._~/?=&%]*$/.test(value) && !value.startsWith("/api/") ? value : "/";
}

/** Reasons shown on the portal's /login page (`/login?error=<reason>`). */
export type SignInFailure = "access_denied" | "login_failed" | "expired" | "not_authorized";

/** An error returned by Hydra to the callback: only "the user said no" is told apart. */
export function upstreamErrorReason(error: string): SignInFailure {
  return error === "access_denied" ? "access_denied" : "login_failed";
}

export function isExpired(tx: Pick<LoginTransaction, "expiresAt">, now: Date): boolean {
  return tx.expiresAt < now;
}

/** Claims of the verified ID token that matter here. */
export interface SignInClaims {
  subject: string;
  /** Lower-cased; null when the token has no e-mail. */
  email: string | null;
  emailVerified: boolean;
  /** Hydra session id (for back-channel logout); null when absent. */
  sid: string | null;
}

export function toSignInClaims(claims: Record<string, unknown> & { sub: string }): SignInClaims {
  return {
    subject: claims.sub,
    email: typeof claims.email === "string" ? claims.email.toLowerCase() : null,
    emailVerified: claims.email_verified === true,
    sid: typeof claims.sid === "string" ? claims.sid : null,
  };
}

export interface SignInCandidate {
  id: string;
  email: string;
  subject: string | null;
  status: "INVITED" | "ACTIVE" | "SUSPENDED";
}

/**
 * An invitation (administrator row without a subject) is claimed by the first sign-in whose ID
 * token carries the same e-mail address, verified by the identity provider. A suspended invitation
 * cannot be claimed.
 */
export function canClaimInvitation(invited: SignInCandidate | null, claims: SignInClaims): invited is SignInCandidate {
  return !!invited && !!claims.email && claims.emailVerified && !invited.subject && invited.status !== "SUSPENDED";
}

/** Why a resolved sign-in may not open a session; null when it may. */
export function refusalReason(admin: SignInCandidate | null): string | null {
  if (!admin) return "not an administrator";
  return admin.status === "ACTIVE" ? null : `status ${admin.status}`;
}
