import { describe, expect, it } from "vitest";
import { PROVIDER_TYPES, identityProviderInputSchema, type IdentityProviderInput } from "@thermis/shared";
import { blankProvider, discoveryRequest } from "./provider-rules";

describe("blankProvider", () => {
  it("starts every type with its own type and a draft status (local accounts start active)", () => {
    for (const t of PROVIDER_TYPES) {
      const p = blankProvider(t);
      expect(p.type).toBe(t);
      expect(p.status).toBe(t === "LOCAL" ? "ACTIVE" : "DRAFT");
    }
  });

  it("gives local accounts a usable default that passes validation", () => {
    expect(identityProviderInputSchema.safeParse(blankProvider("LOCAL")).success).toBe(true);
  });
});

describe("discoveryRequest", () => {
  const values = (type: IdentityProviderInput["type"], extra: Record<string, unknown>) =>
    ({ ...blankProvider(type), ...extra }) as IdentityProviderInput;

  it("Entra ID: tenant, tenancy and cloud instance", () => {
    expect(discoveryRequest(values("ENTRA_ID", { tenantId: "t1", name: "x", clientId: "c" }))).toEqual({
      type: "ENTRA_ID",
      tenantId: "t1",
      tenancy: "SINGLE_TENANT",
      cloudInstance: "https://login.microsoftonline.com",
    });
  });

  it("Azure AD B2C: tenant name and id, policy, custom domain", () => {
    expect(discoveryRequest(values("AZURE_AD_B2C", { tenantName: "contoso", tenantId: "t1" }))).toEqual({
      type: "AZURE_AD_B2C",
      tenantName: "contoso",
      tenantId: "t1",
      policy: "B2C_1_signupsignin",
      customDomain: "",
    });
  });

  it("Entra External ID: subdomain, tenant id, custom domain", () => {
    expect(discoveryRequest(values("ENTRA_EXTERNAL_ID", { tenantSubdomain: "contoso", tenantId: "t1" }))).toEqual({
      type: "ENTRA_EXTERNAL_ID",
      tenantSubdomain: "contoso",
      tenantId: "t1",
      customDomain: "",
    });
  });

  it("Generic OIDC: discovery URL and issuer", () => {
    expect(discoveryRequest(values("GENERIC_OIDC", { discoveryUrl: "https://idp/.well-known/openid-configuration" }))).toEqual({
      type: "GENERIC_OIDC",
      discoveryUrl: "https://idp/.well-known/openid-configuration",
      issuer: "",
    });
  });

  it("local accounts have nothing to discover", () => {
    expect(discoveryRequest(blankProvider("LOCAL"))).toBeNull();
  });
});
