import { describe, expect, it } from "vitest";
import type { ApplicationDetail, ApplicationInput, IdentityProviderSummary, IssuedCredentials } from "@thermis/shared";
import { emptyApplication } from "@/components/applications/application-form";
import { applyTypeChange, emptySamlSettings, splitSaveResult, toggleProvider, unknownDomainCandidates } from "./application-rules";

/** A filled-in web application, as an administrator would leave the wizard before switching type. */
function webApp(): ApplicationInput {
  const app = emptyApplication("WEB");
  return {
    ...app,
    general: { ...app.general, name: "Customer Portal", owner: "CRM" },
    oauth: {
      ...app.oauth,
      tokenEndpointAuthMethod: "private_key_jwt",
      jwksUri: "https://app.example.com/jwks.json",
      tokenEndpointAuthSigningAlg: "ES256",
      redirectUris: ["https://app.example.com/cb"],
      postLogoutRedirectUris: ["https://app.example.com/"],
      allowedCorsOrigins: ["https://app.example.com"],
      audiences: ["api-1"],
    },
    identityProviders: { providerIds: ["p1"], defaultProviderId: "p1" },
  };
}

describe("applyTypeChange", () => {
  it("sets the type and keeps general details", () => {
    const next = applyTypeChange(webApp(), "SPA");
    expect(next.general).toEqual({ ...webApp().general, type: "SPA" });
  });

  it("resets the profile-dependent OAuth settings to the new type's defaults", () => {
    const next = applyTypeChange(webApp(), "SPA");
    expect(next.oauth).toMatchObject({
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code", "refresh_token"],
      requirePkce: true,
      scopes: ["openid", "profile", "email", "offline_access"],
    });
    // Settings the SPA profile also allows are kept.
    expect(next.oauth.redirectUris).toEqual(["https://app.example.com/cb"]);
    expect(next.oauth.allowedCorsOrigins).toEqual(["https://app.example.com"]);
    expect(next.oauth.audiences).toEqual(["api-1"]);
  });

  it("clears redirect URIs and identity providers for a machine-to-machine client", () => {
    const next = applyTypeChange(webApp(), "M2M");
    expect(next.oauth.redirectUris).toEqual([]);
    expect(next.oauth.postLogoutRedirectUris).toEqual([]);
    expect(next.identityProviders?.providerIds).toEqual([]);
    expect(next.oauth.grantTypes).toEqual(["client_credentials"]);
    expect(next.oauth.scopes).toEqual([]);
  });

  it("clears CORS origins when the new profile does not allow them", () => {
    expect(applyTypeChange(webApp(), "NATIVE").oauth.allowedCorsOrigins).toEqual([]);
    expect(applyTypeChange(webApp(), "M2M").oauth.allowedCorsOrigins).toEqual([]);
  });

  it("starts SAML settings and drops the administrator-managed OAuth client details for SAML", () => {
    const next = applyTypeChange(webApp(), "SAML");
    expect(next.saml).toEqual(emptySamlSettings());
    expect(next.oauth).toMatchObject({
      redirectUris: [],
      postLogoutRedirectUris: [],
      jwksUri: "",
      tokenEndpointAuthSigningAlg: "RS256",
      tokenEndpointAuthMethod: "private_key_jwt",
    });
  });

  it("drops SAML settings when switching away from SAML", () => {
    const saml = applyTypeChange(webApp(), "SAML");
    expect(applyTypeChange(saml, "WEB").saml).toBeUndefined();
  });

  it("does not change the values it was given", () => {
    const before = webApp();
    applyTypeChange(before, "M2M");
    expect(before).toEqual(webApp());
  });
});

describe("toggleProvider", () => {
  const none = { providerIds: [] as string[] };

  it("makes the first selected provider the default", () => {
    expect(toggleProvider(none, "p1", true)).toEqual({ providerIds: ["p1"], defaultProviderId: "p1" });
  });

  it("keeps the default when another provider is added", () => {
    expect(toggleProvider({ providerIds: ["p1"], defaultProviderId: "p1" }, "p2", true)).toEqual({
      providerIds: ["p1", "p2"],
      defaultProviderId: "p1",
    });
  });

  it("clears the default and the unknown-domain provider when that provider is removed", () => {
    const state = { providerIds: ["p1", "p2"], defaultProviderId: "p1", unknownDomainProviderId: "p1" };
    expect(toggleProvider(state, "p1", false)).toEqual({
      providerIds: ["p2"],
      defaultProviderId: undefined,
      unknownDomainProviderId: undefined,
    });
  });

  it("keeps the default and the unknown-domain provider when another provider is removed", () => {
    const state = { providerIds: ["p1", "p2"], defaultProviderId: "p1", unknownDomainProviderId: "p1" };
    expect(toggleProvider(state, "p2", false)).toEqual({ providerIds: ["p1"], defaultProviderId: "p1", unknownDomainProviderId: "p1" });
  });
});

describe("unknownDomainCandidates", () => {
  const provider = (id: string, type: IdentityProviderSummary["type"]) => ({ id, type }) as IdentityProviderSummary;

  it("offers the selected providers except local accounts", () => {
    const available = [provider("p1", "ENTRA_ID"), provider("p2", "LOCAL"), provider("p3", "GENERIC_OIDC")];
    expect(unknownDomainCandidates(available, ["p1", "p2"]).map((p) => p.id)).toEqual(["p1"]);
  });
});

describe("splitSaveResult", () => {
  const detail = { id: "a1" } as ApplicationDetail;

  it("returns the application and no credentials for a plain save", () => {
    expect(splitSaveResult(detail)).toEqual({ application: detail, issued: null });
  });

  it("returns the new credentials when the save issued a client secret", () => {
    const res = { application: detail, clientId: "c1", clientSecret: "s1", endpoints: {} } as IssuedCredentials;
    expect(splitSaveResult(res)).toEqual({ application: detail, issued: { clientId: "c1", clientSecret: "s1" } });
  });
});
