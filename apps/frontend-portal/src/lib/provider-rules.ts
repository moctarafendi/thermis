// Identity provider form rules, as plain functions: no React, no react-hook-form.
import type { DiscoveryRequest, IdentityProviderInput, IdentityProviderType } from "@thermis/shared";

/** The form values of a new provider of `type`. */
export function blankProvider(type: IdentityProviderType): IdentityProviderInput {
  const common = {
    name: "",
    description: "",
    tenant: "",
    status: "DRAFT" as const,
    loginButtonLabel: "",
    displayOrder: 100,
    trustEmail: false,
    claimMappings: [],
    userLookupEnabled: false,
    passwordResetUrl: "",
    changePasswordUrl: "",
  };
  const rp = { clientId: "", scopes: ["openid", "profile", "email"] };
  switch (type) {
    case "ENTRA_ID":
      return {
        type,
        ...common,
        ...rp,
        tenantId: "",
        tenancy: "SINGLE_TENANT",
        allowedTenantIds: [],
        cloudInstance: "https://login.microsoftonline.com",
      };
    case "AZURE_AD_B2C":
      return {
        type,
        ...common,
        ...rp,
        scopes: ["openid", "offline_access"],
        tenantName: "",
        tenantId: "",
        policy: "B2C_1_signupsignin",
        customDomain: "",
      };
    case "ENTRA_EXTERNAL_ID":
      return { type, ...common, ...rp, tenantSubdomain: "", tenantId: "", customDomain: "" };
    case "GENERIC_OIDC":
      return {
        type,
        ...common,
        ...rp,
        mode: "discovery",
        discoveryUrl: "",
        issuer: "",
        tokenEndpointAuthMethod: "client_secret_post",
        usePkce: true,
        responseType: "code",
        authorizationEndpoint: "",
        tokenEndpoint: "",
        userinfoEndpoint: "",
        jwksUri: "",
        endSessionEndpoint: "",
      };
    case "LOCAL":
      return { type, ...common, name: "Local Identity", status: "ACTIVE", trustEmail: true };
  }
}

/** What POST /identity-providers/discover needs from the form: the fields that locate the metadata. Null for local accounts. */
export function discoveryRequest(v: IdentityProviderInput): DiscoveryRequest | null {
  switch (v.type) {
    case "GENERIC_OIDC":
      return { type: v.type, discoveryUrl: v.discoveryUrl, issuer: v.issuer };
    case "ENTRA_ID":
      return { type: v.type, tenantId: v.tenantId, tenancy: v.tenancy, cloudInstance: v.cloudInstance };
    case "AZURE_AD_B2C":
      return { type: v.type, tenantName: v.tenantName, tenantId: v.tenantId, policy: v.policy, customDomain: v.customDomain };
    case "ENTRA_EXTERNAL_ID":
      return { type: v.type, tenantSubdomain: v.tenantSubdomain, tenantId: v.tenantId, customDomain: v.customDomain };
    case "LOCAL":
      return null;
  }
}
