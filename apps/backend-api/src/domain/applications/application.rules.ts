// Business rules for applications (≈ domain methods / guard clauses in a .NET domain layer).
// Pure functions: they only look at their arguments and throw AppError when a rule is broken.
import { randomBytes } from "node:crypto";
import type { ApplicationData, AuthMethod } from "@thermis/shared";
import { AppError } from "../../lib/errors.js";
import type {
  AccessTokenStrategy,
  Application,
  CatalogReferences,
  CredentialKind,
  CredentialStatus,
  EffectiveTokenSettings,
  OAuthClient,
  ResolvedReferences,
} from "./application.js";

const SECRET_METHODS = new Set<AuthMethod>(["client_secret_basic", "client_secret_post"]);

/** True for the token endpoint auth methods that use a client secret. */
export function usesClientSecret(method: string): boolean {
  return SECRET_METHODS.has(method as AuthMethod);
}

/** Checks that an existing application may be updated with `data`. */
export function assertCanUpdate(app: Application, data: ApplicationData, expectedVersion: number): void {
  if (app.version !== expectedVersion) throw AppError.versionConflict();
  if (app.type !== data.general.type) {
    throw AppError.validation([
      { path: "general.type", message: "The application type cannot be changed. Register a new application instead." },
    ]);
  }
  if (
    app.oauthClient &&
    usesClientSecret(data.oauth.tokenEndpointAuthMethod) !== usesClientSecret(app.oauthClient.tokenEndpointAuthMethod)
  ) {
    // Switching between secret-based and key-based authentication would require issuing
    // (or silently orphaning) a secret outside the one-time display flow.
    throw AppError.validation([
      {
        path: "oauth.tokenEndpointAuthMethod",
        message: "Switching between client-secret and private_key_jwt authentication is not supported. Register a new application instead.",
      },
    ]);
  }
}

export function assertCanDisable(app: Application): void {
  if (app.status !== "ACTIVE") throw AppError.conflict(`Only active applications can be disabled (current status: ${app.status})`);
}

export function assertCanEnable(app: Application): void {
  if (app.status !== "DISABLED") throw AppError.conflict(`Only disabled applications can be enabled (current status: ${app.status})`);
}

/** Returns the OAuth client whose secret may be rotated, or throws why it cannot be. */
export function assertCanRotateSecret(app: Application): OAuthClient {
  const oc = app.oauthClient;
  if (!oc) throw AppError.conflict("Application has no OAuth client");
  if (!usesClientSecret(oc.tokenEndpointAuthMethod)) {
    throw AppError.conflict(
      oc.tokenEndpointAuthMethod === "none"
        ? "Public clients have no client secret"
        : "This client authenticates with private_key_jwt; rotate keys by updating its JWKS",
    );
  }
  return oc;
}

/** A new random client secret. It is shown once and never stored by Thermis. */
export function newClientSecret(): string {
  return randomBytes(48).toString("base64url");
}

/**
 * Validates the scopes, audiences, identity providers and token policy referenced by `data`
 * against the catalog, and computes the effective token settings.
 * Local accounts may only sign in to the admin portal. Throws a validation error listing every problem at once.
 */
export function resolveReferences(data: ApplicationData, catalog: CatalogReferences, opts: { isAdminPortal: boolean }): ResolvedReferences {
  const { scopes, apiResources: resources, providers, tokenPolicy: policy } = catalog;
  const issues: { path: string; message: string }[] = [];

  const knownScopes = new Set(scopes.map((s) => s.name));
  data.oauth.scopes.forEach((s, i) => {
    if (!knownScopes.has(s)) issues.push({ path: `oauth.scopes.${i}`, message: `Scope '${s}' is not defined in the scope catalog` });
  });
  for (const s of scopes) {
    if (s.apiResource && !s.apiResource.enabled)
      issues.push({ path: "oauth.scopes", message: `Scope '${s.name}' belongs to disabled API resource '${s.apiResource.name}'` });
  }
  data.oauth.audiences.forEach((a, i) => {
    const r = resources.find((x) => x.id === a);
    if (!r) issues.push({ path: `oauth.audiences.${i}`, message: "Unknown API resource" });
    else if (!r.enabled) issues.push({ path: `oauth.audiences.${i}`, message: `API resource '${r.name}' is disabled` });
  });
  data.identityProviders.providerIds.forEach((p, i) => {
    const prov = providers.find((x) => x.id === p);
    if (!prov) issues.push({ path: `identityProviders.providerIds.${i}`, message: "Unknown identity provider" });
    else if (prov.status === "DISABLED") issues.push({ path: `identityProviders.providerIds.${i}`, message: `'${prov.name}' is disabled` });
    else if (prov.type === "LOCAL" && !opts.isAdminPortal) {
      issues.push({
        path: `identityProviders.providerIds.${i}`,
        message: `'${prov.name}' is the local account provider; local accounts can only sign in to the admin portal`,
      });
    }
  });
  // Unknown e-mail domains may go to any assigned provider (DRAFT included, like the assignment
  // itself) except local accounts and disabled providers. Shared validation checks it is assigned.
  const fallback = providers.find((x) => x.id === data.identityProviders.unknownDomainProviderId);
  if (fallback?.type === "LOCAL") {
    issues.push({
      path: "identityProviders.unknownDomainProviderId",
      message: `'${fallback.name}' is the local account provider; unknown e-mail domains cannot go to it`,
    });
  } else if (fallback?.status === "DISABLED") {
    issues.push({ path: "identityProviders.unknownDomainProviderId", message: `'${fallback.name}' is disabled` });
  }
  if (!policy)
    issues.push({
      path: "token.tokenPolicyId",
      message: data.token.tokenPolicyId ? "Unknown token policy" : "No default token policy exists; run the seed",
    });
  if (issues.length) throw AppError.validation(issues);

  const p = policy!;
  const isM2M = data.general.type === "M2M";
  const token: EffectiveTokenSettings = {
    accessTokenTtl: data.token.accessTokenTtl ?? p.accessTokenTtl,
    idTokenTtl: data.token.idTokenTtl ?? p.idTokenTtl,
    refreshTokenTtl: data.token.refreshTokenTtl ?? p.refreshTokenTtl,
    clientCredentialsTtl: isM2M ? (data.token.accessTokenTtl ?? p.clientCredentialsTtl) : p.clientCredentialsTtl,
    issueRefreshToken: data.token.issueRefreshToken ?? (p.issueRefreshToken && data.oauth.grantTypes.includes("refresh_token")),
    accessTokenStrategy: (data.token.accessTokenStrategy ?? p.accessTokenStrategy) as AccessTokenStrategy,
  };
  if (token.issueRefreshToken && !data.oauth.grantTypes.includes("refresh_token")) token.issueRefreshToken = false;

  return {
    scopeIds: scopes.map((s) => s.id),
    audienceIds: resources.map((r) => r.id),
    audienceValues: data.oauth.audiences.map((a) => resources.find((r) => r.id === a)!.audience),
    providerIds: data.identityProviders.providerIds,
    tokenPolicyId: p.id,
    token,
  };
}

/** Credential metadata recorded for the authentication method in `data`. */
export interface CredentialDescriptor {
  kind: CredentialKind;
  /** Omitted = column left unset. */
  jwksUri?: string | null;
  /** Omitted = column left unset. */
  keyIds?: string[];
  /** Public clients have no credential: their record is created already revoked. */
  status?: CredentialStatus;
}

export function credentialFor(data: ApplicationData): CredentialDescriptor {
  const pkj = data.oauth.tokenEndpointAuthMethod === "private_key_jwt";
  return {
    kind: pkj ? "PRIVATE_KEY_JWT" : "CLIENT_SECRET",
    jwksUri: pkj && data.oauth.jwksUri ? data.oauth.jwksUri : null,
    keyIds: pkj ? (data.oauth.jwks?.keys ?? []).map((k) => k.kid) : [],
    ...(data.oauth.tokenEndpointAuthMethod === "none" ? { status: "REVOKED" as const } : {}),
  };
}

/** True when a private_key_jwt client's key set changed and a new credential record is needed. */
export function needsNewKeyCredential(oc: OAuthClient, data: ApplicationData): boolean {
  if (data.oauth.tokenEndpointAuthMethod !== "private_key_jwt") return false;
  const current = oc.credentials.find((c) => c.status === "ACTIVE");
  const keyIds = (data.oauth.jwks?.keys ?? []).map((k) => k.kid);
  return (
    !current ||
    current.kind !== "PRIVATE_KEY_JWT" ||
    current.jwksUri !== (data.oauth.jwksUri || null) ||
    current.keyIds.join() !== keyIds.join()
  );
}
