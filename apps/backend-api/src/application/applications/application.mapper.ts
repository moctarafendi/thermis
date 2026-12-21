// Mapping between the API input/output (DTOs from @thermis/shared), the domain model and the
// Hydra client document (≈ AutoMapper profiles / mapping extensions in .NET). No I/O here.
import {
  APPLICATION_PROFILES,
  type ApplicationData,
  type ApplicationDetail,
  type ApplicationSummary,
  type AuthMethod,
  type GrantType,
  type OidcEndpoints,
  type SamlApplicationDetail,
  type SamlServiceProviderConfig,
} from "@thermis/shared";
import { parseSpMetadata, samlBridgeEndpoints, type SamlBridgeSettings } from "../../domain/applications/saml.js";
import type { SamlServiceProvider } from "../../domain/applications/application.js";
import type { AccessTokenStrategy, Application, ApplicationListItem, ResolvedReferences } from "../../domain/applications/application.js";
import { canonicalClient, hashClient, parseGoDuration } from "../../hydra/client-mapper.js";
import type { OAuth2Client } from "../../hydra/hydra-admin.js";
import type { ApplicationColumns, ClientUris, OAuthClientMirror } from "./ports.js";

export function toApplicationColumns(data: ApplicationData, refs: ResolvedReferences): ApplicationColumns {
  return {
    name: data.general.name,
    description: data.general.description || null,
    type: data.general.type,
    owner: data.general.owner,
    businessDomain: data.general.businessDomain,
    environment: data.general.environment,
    logoUrl: data.general.logoUrl || null,
    requirePkce: data.oauth.requirePkce,
    tokenPolicyId: refs.tokenPolicyId,
    accessTokenTtl: data.token.accessTokenTtl ?? null,
    idTokenTtl: data.token.idTokenTtl ?? null,
    refreshTokenTtl: data.token.refreshTokenTtl ?? null,
    issueRefreshToken: data.token.issueRefreshToken ?? null,
  };
}

/** The local mirror of a client as Hydra returned it after a successful write. */
export function toOAuthClientMirror(data: ApplicationData, hydra: OAuth2Client): OAuthClientMirror {
  return {
    clientType: APPLICATION_PROFILES[data.general.type].clientType,
    tokenEndpointAuthMethod: data.oauth.tokenEndpointAuthMethod,
    grantTypes: hydra.grant_types ?? [],
    responseTypes: hydra.response_types ?? [],
    accessTokenStrategy: hydra.access_token_strategy ?? "opaque",
    skipConsent: !!hydra.skip_consent,
    configHash: hashClient(hydra),
    syncStatus: "IN_SYNC",
    syncDetail: null,
    lastSyncedAt: new Date(),
  };
}

export function toClientUris(data: ApplicationData): ClientUris {
  return { redirectUris: data.oauth.redirectUris, postLogoutRedirectUris: data.oauth.postLogoutRedirectUris };
}

/** Snapshot stored in the configuration history (secrets are redacted when written). */
export function toHistorySnapshot(data: ApplicationData, hydra: OAuth2Client) {
  return { application: data, hydra: canonicalClient(hydra) };
}

export function toApplicationSummary(a: ApplicationListItem): ApplicationSummary {
  return {
    id: a.id,
    name: a.name,
    clientId: a.oauthClient?.hydraClientId ?? null,
    type: a.type,
    environment: a.environment,
    businessDomain: a.businessDomain,
    owner: a.owner,
    status: a.status,
    grantTypes: a.oauthClient?.grantTypes ?? [],
    identityProviders: a.identityProviders.map((p) => ({ id: p.provider.id, name: p.provider.name, type: p.provider.type })),
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

/**
 * Detail view of an application. `live` is the client as currently stored in Hydra (null when it
 * is missing); its values win over the local mirror so the portal shows what is really enforced.
 */
export function toApplicationDetail(
  app: Application,
  live: OAuth2Client | null,
  endpoints: OidcEndpoints,
  samlBridge: SamlBridgeSettings | null = null,
  adminPortalClientId = "",
): ApplicationDetail {
  const oc = app.oauthClient;
  const p = app.tokenPolicy;
  let sync: ApplicationDetail["sync"] = { status: "UNKNOWN", detail: null, lastSyncedAt: oc?.lastSyncedAt?.toISOString() ?? null };
  if (oc) {
    if (!live) sync = { ...sync, status: "MISSING_IN_HYDRA", detail: "The OAuth client was not found in Hydra" };
    else if (oc.configHash && hashClient(live) !== oc.configHash)
      sync = { ...sync, status: "DRIFTED", detail: "Hydra configuration differs from the last configuration written by Thermis" };
    else sync = { ...sync, status: "IN_SYNC" };
  }
  const lifespan = (field: keyof OAuth2Client, fallback: number) => parseGoDuration(live?.[field] as string | undefined) ?? fallback;
  const effective = {
    accessTokenTtl: lifespan("authorization_code_grant_access_token_lifespan", app.accessTokenTtl ?? p?.accessTokenTtl ?? 3600),
    idTokenTtl: lifespan("authorization_code_grant_id_token_lifespan", app.idTokenTtl ?? p?.idTokenTtl ?? 3600),
    refreshTokenTtl: lifespan("authorization_code_grant_refresh_token_lifespan", app.refreshTokenTtl ?? p?.refreshTokenTtl ?? 2592000),
    clientCredentialsTtl: lifespan("client_credentials_grant_access_token_lifespan", p?.clientCredentialsTtl ?? 3600),
  };
  const defaultProvider = app.identityProviders.find((x) => x.isDefault)?.providerId;
  const unknownDomainProvider = app.identityProviders.find((x) => x.isUnknownDomainFallback)?.providerId;
  const sortedAudiences = app.audiences.map((a) => a.apiResource);
  return {
    id: app.id,
    version: app.version,
    status: app.status,
    statusReason: app.statusReason,
    isAdminPortal: oc?.hydraClientId === adminPortalClientId,
    general: {
      name: app.name,
      description: app.description ?? "",
      type: app.type,
      owner: app.owner,
      businessDomain: app.businessDomain,
      environment: app.environment,
      logoUrl: app.logoUrl ?? "",
    },
    oauth: {
      clientId: oc?.hydraClientId ?? null,
      clientType: APPLICATION_PROFILES[app.type].clientType,
      tokenEndpointAuthMethod: (live?.token_endpoint_auth_method ??
        oc?.tokenEndpointAuthMethod ??
        APPLICATION_PROFILES[app.type].authMethods[0]) as AuthMethod,
      ...(live?.token_endpoint_auth_signing_alg ? { tokenEndpointAuthSigningAlg: live.token_endpoint_auth_signing_alg } : {}),
      jwksUri: live?.jwks_uri ?? "",
      ...(live?.jwks?.keys?.length ? { jwks: { keys: live.jwks.keys as unknown as Record<string, unknown>[] } } : {}),
      grantTypes: (live?.grant_types ?? oc?.grantTypes ?? []) as GrantType[],
      responseTypes: live?.response_types ?? oc?.responseTypes ?? [],
      redirectUris: live?.redirect_uris ?? oc?.redirectUris.map((r) => r.uri) ?? [],
      postLogoutRedirectUris: live?.post_logout_redirect_uris ?? oc?.postLogoutRedirectUris.map((r) => r.uri) ?? [],
      allowedCorsOrigins: live?.allowed_cors_origins ?? [],
      scopes: live?.scope ? live.scope.split(" ").filter(Boolean) : app.scopes.map((s) => s.scope.name),
      audiences: sortedAudiences.map((r) => r.id),
      audienceValues: live?.audience ?? sortedAudiences.map((r) => r.audience),
      requireConsent: live ? !live.skip_consent : !(oc?.skipConsent ?? false),
      requirePkce: app.requirePkce,
    },
    identityProviders: {
      providerIds: app.identityProviders.map((x) => x.providerId),
      ...(defaultProvider ? { defaultProviderId: defaultProvider } : {}),
      ...(unknownDomainProvider ? { unknownDomainProviderId: unknownDomainProvider } : {}),
      providers: app.identityProviders.map((x) => ({ id: x.provider.id, name: x.provider.name, type: x.provider.type })),
    },
    token: {
      ...(app.tokenPolicyId ? { tokenPolicyId: app.tokenPolicyId } : {}),
      ...(p ? { tokenPolicyName: p.name } : {}),
      ...(app.accessTokenTtl != null ? { accessTokenTtl: app.accessTokenTtl } : {}),
      ...(app.idTokenTtl != null ? { idTokenTtl: app.idTokenTtl } : {}),
      ...(app.refreshTokenTtl != null ? { refreshTokenTtl: app.refreshTokenTtl } : {}),
      ...(app.issueRefreshToken != null ? { issueRefreshToken: app.issueRefreshToken } : {}),
      accessTokenStrategy: (live?.access_token_strategy ?? oc?.accessTokenStrategy ?? "opaque") as AccessTokenStrategy,
      effective,
      claims: app.claims.map((c) => ({ claimName: c.claimName, source: c.source, value: c.value, target: c.target })),
    },
    permissions: app.permissions.map((x) => ({
      id: x.permission.id,
      name: x.permission.name,
      apiResourceName: x.permission.apiResource.name,
    })),
    credentials: (oc?.credentials ?? []).map((c) => ({
      id: c.id,
      kind: c.kind,
      status: c.status,
      jwksUri: c.jwksUri,
      keyIds: c.keyIds,
      createdAt: c.createdAt.toISOString(),
      supersededAt: c.supersededAt?.toISOString() ?? null,
    })),
    sync,
    endpoints,
    ...(app.samlServiceProvider ? { saml: toSamlDetail(app.samlServiceProvider, app.environment, samlBridge) } : {}),
    createdAt: app.createdAt.toISOString(),
    updatedAt: app.updatedAt.toISOString(),
    disabledAt: app.disabledAt?.toISOString() ?? null,
  };
}

const samlAttributes = (value: unknown): SamlServiceProviderConfig["attributes"] =>
  Array.isArray(value) ? (value as SamlServiceProviderConfig["attributes"]) : [];

function toSamlDetail(
  s: SamlServiceProvider,
  environment: Application["environment"],
  bridge: SamlBridgeSettings | null,
): SamlApplicationDetail {
  let md: ReturnType<typeof parseSpMetadata> | null = null;
  try {
    md = parseSpMetadata(s.metadataXml, environment);
  } catch {
    // Stored metadata was valid when saved; a later rule change must not break the detail view.
  }
  const idp = bridge ? samlBridgeEndpoints(bridge) : null;
  return {
    metadataXml: s.metadataXml,
    nameIdFormat: s.nameIdFormat as SamlApplicationDetail["nameIdFormat"],
    attributes: samlAttributes(s.attributes),
    requireSignedAuthnRequests: s.requireSignedAuthnRequests,
    signResponse: s.signResponse,
    entityId: s.entityId,
    acsUrl: s.acsUrl,
    spSignsAuthnRequests: md?.spSignsAuthnRequests ?? false,
    spWantsAssertionsSigned: md?.spWantsAssertionsSigned ?? false,
    spSigningCertificates: md?.signingCertificates ?? 0,
    idp: idp ? { entityId: idp.entityId, metadataUrl: idp.metadataUrl, ssoUrl: idp.ssoUrl } : null,
  };
}

export function toSamlServiceProviderConfig(r: {
  id: string;
  name: string;
  hydraClientId: string;
  saml: SamlServiceProvider;
}): SamlServiceProviderConfig {
  return {
    applicationId: r.id,
    name: r.name,
    clientId: r.hydraClientId,
    entityId: r.saml.entityId,
    acsUrl: r.saml.acsUrl,
    metadataXml: r.saml.metadataXml,
    nameIdFormat: r.saml.nameIdFormat as SamlServiceProviderConfig["nameIdFormat"],
    attributes: samlAttributes(r.saml.attributes),
    requireSignedAuthnRequests: r.saml.requireSignedAuthnRequests,
    signResponse: r.saml.signResponse,
  };
}
