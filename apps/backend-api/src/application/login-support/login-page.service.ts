// What the login app shows: the login page of an application, home-realm discovery, the
// configuration of an upstream provider, the consent page, and where to change a password.
import { PROFILE_CLAIMS, emailDomainOf, normaliseEmail } from "@thermis/shared";
import { secretContext } from "../identity-providers/identity-provider-command.service.js";
import { providerAuthority } from "../../domain/identity-providers/provider-adapters.js";
import { directoryTargetOf } from "../../domain/login/login.js";
import { AppError } from "../../lib/errors.js";
import type { DirectoryLookupPort, LoginSupportRepository, SecretDecryptor, Warner } from "./ports.js";

/** Read on every login page view; settings change rarely, so a change shows within this time. */
const LOGIN_CONTEXT_CACHE_MS = 5_000;
const LOGIN_CONTEXT_CACHE_MAX = 1_000;

export class LoginPageService {
  private readonly loginContextCache = new Map<string, { at: number; body: unknown }>();

  constructor(
    private readonly repository: LoginSupportRepository,
    private readonly vault: SecretDecryptor,
    private readonly directory: DirectoryLookupPort,
    private readonly allowInsecureDiscovery: boolean,
    private readonly log: Warner,
    private readonly adminPortalClientId: string,
  ) {}

  /** The application behind `clientId` and its active providers (cached for a few seconds). */
  async loginContext(clientId: string): Promise<unknown> {
    const hit = this.loginContextCache.get(clientId);
    if (hit && Date.now() - hit.at < LOGIN_CONTEXT_CACHE_MS) return hit.body;
    const body = await this.loadLoginContext(clientId);
    this.loginContextCache.delete(clientId);
    if (this.loginContextCache.size >= LOGIN_CONTEXT_CACHE_MAX) this.loginContextCache.delete(this.loginContextCache.keys().next().value!);
    this.loginContextCache.set(clientId, { at: Date.now(), body });
    return body;
  }

  private async loadLoginContext(clientId: string) {
    const row = await this.repository.findLoginContext(clientId);
    if (!row) return { registered: false };
    return {
      registered: true,
      application: row.application,
      providers: row.providers
        .filter((p) => p.status === "ACTIVE")
        // Local accounts sign in to the admin portal only, whatever the database holds.
        .filter((p) => p.type !== "LOCAL" || clientId === this.adminPortalClientId)
        .map((p) => ({
          id: p.id,
          slug: p.slug,
          name: p.name,
          type: p.type,
          label: p.loginButtonLabel || p.name,
          isDefault: p.isDefault,
          // Home-realm discovery: the login page asks for the e-mail first when any
          // provider of the application owns an e-mail domain.
          hasEmailDomains: p.activeEmailDomains > 0,
          // E-mail addresses of unregistered domains go to this provider ("Continue" and
          // "Forgot password?" both use it); without one they go to local accounts or are refused.
          unknownDomainFallback: p.isUnknownDomainFallback,
          passwordResetUrl: p.passwordResetUrl,
        })),
    };
  }

  /**
   * Home-realm discovery (port of the Duende login `OnPost`): validates the e-mail, finds the
   * provider that owns its domain and optionally confirms the account exists upstream.
   * The login app decides what to do with the answer (it knows the application's providers).
   * `lookup: false` skips the upstream directory: the login app only needs the domain's provider
   * when it checks the e-mail of an SSO session or a federation callback.
   */
  async homeRealm(rawEmail: string, options: { lookup?: boolean } = {}) {
    const email = normaliseEmail(rawEmail);
    if (!email) return { result: "invalid_email" };
    const row = await this.repository.findEmailDomainRoute(emailDomainOf(email));
    if (!row) return { result: "unknown_domain" };
    // Deactivated domains are refused outright (Duende: IsActive == false -> "Invalid email domain").
    if (!row.isActive || row.provider.status !== "ACTIVE") return { result: "inactive_domain" };
    const p = row.provider;

    let lookup: "found" | "not_found" | "unavailable" | "skipped" = "skipped";
    const target =
      p.userLookupEnabled && options.lookup !== false
        ? directoryTargetOf(p, (envelope) => this.vault.decrypt(envelope, secretContext(p.id)))
        : null;
    if (target) lookup = await this.directory.userExists(target, email);
    else if (p.userLookupEnabled && options.lookup !== false)
      this.log.warn({ providerId: p.id }, "user lookup is enabled but the provider has no usable client credentials / tenant");

    return {
      result: "ok",
      email,
      provider: { id: p.id, slug: p.slug, type: p.type, name: p.name },
      lookup,
      passwordResetUrl: p.passwordResetUrl,
      groupLabel: row.groupLabel,
    };
  }

  /**
   * /Account/ChangePassword: where to send this e-mail address (Duende: group AIHO-SO -> Azure AD
   * policy, anything else -> B2C policy). Registered domain: its provider's changePasswordUrl.
   * Unregistered domain: the first active Azure AD B2C provider (displayOrder, then creation date)
   * that has a changePasswordUrl. Like Duende, the domain's isActive flag is not checked.
   */
  async changePasswordTarget(rawEmail: string) {
    const email = normaliseEmail(rawEmail);
    if (!email) return { result: "invalid_email" };
    const provider = await this.repository.findDomainProvider(emailDomainOf(email));
    if (provider) {
      if (!provider.changePasswordUrl) return { result: "not_configured", providerId: provider.id, source: "email_domain" };
      return { result: "ok", url: provider.changePasswordUrl, providerId: provider.id, source: "email_domain" };
    }
    const b2c = await this.repository.findDefaultB2cChangePassword();
    if (!b2c) return { result: "not_configured", source: "default_b2c" };
    return { result: "ok", url: b2c.changePasswordUrl, providerId: b2c.id, source: "default_b2c" };
  }

  /** Everything the login app needs to run an upstream sign-in; the client secret is decrypted. */
  async providerBySlug(slug: string) {
    const p = await this.repository.findProviderBySlug(slug);
    if (!p || p.status !== "ACTIVE") throw AppError.notFound("Identity provider");
    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      type: p.type,
      trustEmail: p.trustEmail,
      passwordResetUrl: p.passwordResetUrl,
      claimMappings: p.claimMappings.map((m) => ({ sourceClaim: m.sourceClaim, targetClaim: m.targetClaim })),
      oidc: p.oidc
        ? {
            issuer: p.oidc.issuer,
            clientId: p.oidc.clientId,
            // Decrypted only for the login app, only over the private listener.
            clientSecret: p.oidc.clientSecretEnvelope ? this.vault.decrypt(p.oidc.clientSecretEnvelope, secretContext(p.id)) : null,
            tokenEndpointAuthMethod: p.oidc.tokenEndpointAuthMethod,
            authorizationEndpoint: p.oidc.authorizationEndpoint,
            tokenEndpoint: p.oidc.tokenEndpoint,
            userinfoEndpoint: p.oidc.userinfoEndpoint,
            jwksUri: p.oidc.jwksUri,
            endSessionEndpoint: p.oidc.endSessionEndpoint,
            scopes: p.oidc.scopes,
            usePkce: p.oidc.usePkce,
          }
        : null,
      entra: p.entraId ? { tenancy: p.entraId.tenancy, tenantId: p.entraId.tenantId, allowedTenantIds: p.entraId.allowedTenantIds } : null,
      authority: providerAuthority(p),
      allowInsecure: this.allowInsecureDiscovery,
    };
  }

  /** The consent page: every catalog scope (profile claims only) and the application's claims. */
  async consentContext(clientId: string) {
    const row = await this.repository.findConsentContext(clientId);
    if (!row) return { registered: false };
    const scopes = await this.repository.listCatalogScopes();
    return {
      registered: true,
      application: row.application,
      scopes: scopes.map((s) => ({
        name: s.name,
        displayName: s.displayName,
        description: s.description,
        kind: s.kind,
        claims: s.claims.filter((c) => (PROFILE_CLAIMS as readonly string[]).includes(c)),
        showInConsent: s.showInConsent,
        apiResource: s.apiResourceName,
      })),
      claims: row.claims,
    };
  }
}
