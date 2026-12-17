import { describe, expect, it } from "vitest";
import { identityProviderInputSchema } from "@thermis/shared";
import { azureProvidersFromEnv } from "../src/scripts/azure-providers.js";

const AAD = {
  AZURE_AD_TENANT_ID: "11111111-2222-3333-4444-555555555555",
  AZURE_AD_CLIENT_ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  AZURE_AD_CLIENT_SECRET: "abc~secret",
};
const B2C = {
  AZURE_B2C_TENANT_ID: "66666666-7777-8888-9999-000000000000",
  AZURE_B2C_TENANT_NAME: "astraaffco",
  AZURE_B2C_POLICY: "B2C_1_signin",
  AZURE_B2C_CLIENT_ID: "ffffffff-1111-2222-3333-444444444444",
  AZURE_B2C_CLIENT_SECRET: "xyz~secret",
};

describe("azureProvidersFromEnv (Duende appsettings Authentication:AAD / ADB2C)", () => {
  it("configures nothing when the variables are empty", () => {
    expect(azureProvidersFromEnv({ AZURE_AD_TENANT_ID: "", AZURE_B2C_CLIENT_ID: " " })).toEqual([]);
  });

  it("maps AAD and ADB2C to valid Entra ID and B2C providers", () => {
    const out = azureProvidersFromEnv({
      ...AAD,
      ...B2C,
      AZURE_AD_PASSWORD_RESET_URL: "https://passwordreset.microsoftonline.com/",
      AZURE_AD_USER_LOOKUP: "true",
    });
    expect(out.map((p) => p.slug)).toEqual(["astra-ad", "astra-b2c"]);
    for (const p of out) expect(identityProviderInputSchema.safeParse(p.input).success).toBe(true);
    expect(out[0]!.input).toMatchObject({
      type: "ENTRA_ID",
      tenantId: AAD.AZURE_AD_TENANT_ID,
      clientId: AAD.AZURE_AD_CLIENT_ID,
      clientSecret: AAD.AZURE_AD_CLIENT_SECRET,
      userLookupEnabled: true,
    });
    expect(out[1]!.input).toMatchObject({ type: "AZURE_AD_B2C", tenantName: "astraaffco", policy: "B2C_1_signin" });
  });

  it("reports a missing tenant as a validation error instead of guessing", () => {
    const [p] = azureProvidersFromEnv({ AZURE_AD_CLIENT_ID: AAD.AZURE_AD_CLIENT_ID });
    expect(identityProviderInputSchema.safeParse(p!.input).success).toBe(false);
  });

  it("routes the configured e-mail domains (Duende RegisteredDomains) and defaults to every application", () => {
    const [ad, b2c] = azureProvidersFromEnv({
      ...AAD,
      ...B2C,
      AZURE_AD_EMAIL_DOMAINS: "ai.astra.co.id, @Astra.co.id",
      AZURE_B2C_EMAIL_DOMAINS: "affco.co.id",
      AZURE_B2C_APPLICATIONS: "app-a,App B",
    });
    expect(ad!.emailDomains).toEqual([
      { domain: "ai.astra.co.id", groupLabel: "AIHO-SO" },
      { domain: "astra.co.id", groupLabel: "AIHO-SO" },
    ]);
    expect(ad!.applications).toBe("*");
    expect(b2c!.emailDomains).toEqual([{ domain: "affco.co.id", groupLabel: "AFFCO" }]);
    expect(b2c!.applications).toEqual(["app-a", "App B"]);
  });

  it("can opt out of application assignment", () => {
    const [ad] = azureProvidersFromEnv({ ...AAD, AZURE_AD_APPLICATIONS: "none" });
    expect(ad!.applications).toEqual([]);
  });
});
