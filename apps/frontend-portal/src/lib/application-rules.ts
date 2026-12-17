// Form rules for applications, as plain functions: no React, no react-hook-form.
// The form components call these and write the result back; tests call them directly.
import {
  APPLICATION_PROFILES,
  DEFAULT_SAML_ATTRIBUTES,
  defaultsForType,
  type ApplicationDetail,
  type ApplicationInput,
  type ApplicationType,
  type IdentityProviderSummary,
  type IssuedCredentials,
} from "@thermis/shared";

/** Settings of a new SAML application (the metadata is pasted or uploaded by the administrator). */
export const emptySamlSettings = () => ({
  metadataXml: "",
  nameIdFormat: "emailAddress" as const,
  attributes: DEFAULT_SAML_ATTRIBUTES.map((a) => ({ ...a })),
  requireSignedAuthnRequests: true,
  signResponse: true,
});

/**
 * The form values after the administrator picks another application type: the protocol settings
 * that depend on the client profile go back to the type's defaults, and settings the new profile
 * forbids are cleared. Everything else is kept.
 */
export function applyTypeChange(values: ApplicationInput, type: ApplicationType): ApplicationInput {
  const d = defaultsForType(type);
  const oauth: ApplicationInput["oauth"] = {
    ...values.oauth,
    tokenEndpointAuthMethod: d.tokenEndpointAuthMethod,
    grantTypes: d.grantTypes as ApplicationInput["oauth"]["grantTypes"],
    requirePkce: d.requirePkce,
    scopes: d.scopes,
  };
  let identityProviders = values.identityProviders;
  if (type === "M2M") {
    oauth.redirectUris = [];
    oauth.postLogoutRedirectUris = [];
    identityProviders = { ...identityProviders, providerIds: [] };
  }
  if (!APPLICATION_PROFILES[type].corsAllowed) oauth.allowedCorsOrigins = [];
  // SAML applications: the OAuth client is managed by Thermis; SP settings instead.
  if (type === "SAML") {
    oauth.redirectUris = [];
    oauth.postLogoutRedirectUris = [];
    oauth.jwksUri = "";
    oauth.tokenEndpointAuthSigningAlg = "RS256";
  }
  return {
    ...values,
    general: { ...values.general, type },
    oauth,
    identityProviders,
    saml: type === "SAML" ? emptySamlSettings() : undefined,
  };
}

interface ProviderSelection {
  providerIds: string[];
  defaultProviderId?: string;
  unknownDomainProviderId?: string;
}

/**
 * Selects or unselects one identity provider. The first provider selected becomes the default;
 * removing the default or the unknown-domain provider clears that choice too.
 */
export function toggleProvider<T extends ProviderSelection>(state: T, id: string, on: boolean): T {
  const providerIds = on ? [...state.providerIds, id] : state.providerIds.filter((x) => x !== id);
  const next = { ...state, providerIds };
  if (on && providerIds.length === 1) next.defaultProviderId = id;
  if (!on && state.defaultProviderId === id) next.defaultProviderId = undefined;
  if (!on && state.unknownDomainProviderId === id) next.unknownDomainProviderId = undefined;
  return next;
}

/** Providers that may receive users of unregistered e-mail domains: selected, and not local accounts. */
export function unknownDomainCandidates<T extends Pick<IdentityProviderSummary, "id" | "type">>(available: T[], selected: string[]): T[] {
  return available.filter((p) => selected.includes(p.id) && p.type !== "LOCAL");
}

/** PUT /applications/:id answers with the application, or with new credentials when it issued a secret. */
export function splitSaveResult(res: ApplicationDetail | IssuedCredentials): {
  application: ApplicationDetail;
  issued: { clientId: string; clientSecret: string | null } | null;
} {
  if ("clientId" in res && "application" in res)
    return { application: res.application, issued: { clientId: res.clientId, clientSecret: res.clientSecret } };
  return { application: res as ApplicationDetail, issued: null };
}
