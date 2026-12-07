import type { HomeRealmResult, LoginContext } from "../application/ports.js";

/**
 * Home-realm discovery decisions for the e-mail-first sign-in page.
 *
 * Port of the Duende `Login.OnPost` handler:
 *   1. the e-mail must be valid,
 *   2. its domain must be registered and active (Duende `RegisteredDomains`); unregistered
 *      domains fall back to local accounts when the application allows them,
 *   3. the domain decides the directory (Duende: group "AIHO-SO" -> Azure AD, otherwise
 *      Azure AD B2C; Thermis: each domain is mapped to an identity provider),
 *   4. optionally the account must exist upstream (Microsoft Graph),
 *   5. "Login" redirects to the provider with login_hint; "Forgot password" redirects to the
 *      provider's password reset page.
 *
 * Kept free of Express so every branch can be unit-tested.
 */
export type HomeRealmAction = "login" | "forgot";

export type HomeRealmDecision =
  | { kind: "error"; message: string; reason: string }
  | { kind: "federate"; slug: string; loginHint: string; providerId: string }
  | { kind: "reset"; url: string; providerId: string }
  | { kind: "local"; email: string };

type Providers = NonNullable<LoginContext["providers"]>;

export const MESSAGES = {
  invalidEmail: "Enter a valid e-mail address.",
  // Same wording as Duende for unknown and inactive domains.
  invalidDomain: "Invalid e-mail domain. Use your company e-mail address.",
  notAllowed: "Accounts from this e-mail domain cannot sign in to this application.",
  // Deliberately generic (does not confirm whether the address exists).
  notFound: "We could not sign you in with this e-mail address. Check the address and try again.",
  noReset: "Password reset is not available for this account type. Contact your administrator.",
  localReset: "To reset the password of a local account, contact your administrator.",
} as const;

export function decideHomeRealm(hr: HomeRealmResult, providers: Providers, action: HomeRealmAction, typedEmail: string): HomeRealmDecision {
  const local = providers.find((p) => p.type === "LOCAL");
  if (hr.result === "invalid_email") return { kind: "error", message: MESSAGES.invalidEmail, reason: "invalid_email" };
  if (hr.result === "inactive_domain") return { kind: "error", message: MESSAGES.invalidDomain, reason: "inactive_email_domain" };
  if (hr.result === "unknown_domain") {
    // Not a federated domain: fall back to the local account store if this app accepts it.
    if (local) return action === "forgot" ? { kind: "error", message: MESSAGES.localReset, reason: "local_password_reset" } : { kind: "local", email: typedEmail.trim().toLowerCase() };
    return { kind: "error", message: MESSAGES.invalidDomain, reason: "unknown_email_domain" };
  }
  const assigned = providers.find((p) => p.id === hr.provider.id);
  if (!assigned) return { kind: "error", message: MESSAGES.notAllowed, reason: "provider_not_allowed" };
  // "unavailable" (Graph unreachable / permission missing) fails open: Microsoft still
  // authenticates the user, the lookup only improves the error message.
  if (hr.lookup === "not_found") return { kind: "error", message: MESSAGES.notFound, reason: "user_not_found" };
  if (action === "forgot") {
    if (!hr.passwordResetUrl) return { kind: "error", message: MESSAGES.noReset, reason: "password_reset_not_configured" };
    return { kind: "reset", url: passwordResetTarget(hr.passwordResetUrl, hr.provider.type, hr.email), providerId: hr.provider.id };
  }
  return { kind: "federate", slug: assigned.slug, loginHint: hr.email, providerId: hr.provider.id };
}

/** B2C / External ID reset flows accept login_hint (Duende appended `&login_hint=`). */
export function passwordResetTarget(url: string, providerType: string, email: string): string {
  if (providerType !== "AZURE_AD_B2C" && providerType !== "ENTRA_EXTERNAL_ID") return url;
  const u = new URL(url);
  u.searchParams.set("login_hint", email);
  return u.href;
}

/** B2C returns AADB2C90118 when the user clicks "Forgot your password?" on its own page. */
export const isB2cForgotPassword = (providerType: string, description: string) => providerType === "AZURE_AD_B2C" && description.includes("AADB2C90118");

/** The e-mail-first page is used when any provider of the application owns a domain. */
export const usesHomeRealmDiscovery = (providers: Providers) => providers.some((p) => p.hasEmailDomains);
