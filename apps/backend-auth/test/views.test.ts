import { describe, expect, it } from "vitest";
import { html, layout, raw } from "../src/api/views.js";
import { mapProfile, tenantAllowed, upstreamSubject } from "../src/domain/federation.js";
import type { ProviderRuntime } from "../src/infrastructure/internal-api.js";

describe("views", () => {
  it("escapes every interpolation", () => {
    const evil = `"><script>alert(1)</script>`;
    const out = layout(
      "t",
      html`<p>${evil}</p>
        <a href="${evil}">x</a>`,
      { appName: evil },
    );
    expect(out).not.toContain("<script>alert");
    expect(out).toContain("&lt;script&gt;");
    expect(html`${raw("<b>ok</b>")}`.value).toBe("<b>ok</b>");
  });
});

const base: ProviderRuntime = {
  id: "p",
  slug: "s",
  name: "n",
  type: "GENERIC_OIDC",
  trustEmail: false,
  passwordResetUrl: null,
  claimMappings: [],
  oidc: null,
  entra: null,
  allowInsecure: false,
};

describe("federation helpers", () => {
  it("only trusts email_verified from the IdP unless the provider is trusted", () => {
    expect(mapProfile(base, { email: "A@x.com" })).toMatchObject({ email: "a@x.com", email_verified: false });
    expect(mapProfile({ ...base, trustEmail: true }, { email: "a@x.com" }).email_verified).toBe(true);
    expect(mapProfile(base, { email: "a@x.com", email_verified: true }).email_verified).toBe(true);
  });

  it("applies B2C defaults and admin mappings", () => {
    const b2c = { ...base, type: "AZURE_AD_B2C" as const, claimMappings: [{ sourceClaim: "extension_Dept", targetClaim: "groups" }] };
    expect(mapProfile(b2c, { emails: ["c@b2c.com"], extension_Dept: "Sales" })).toMatchObject({ email: "c@b2c.com", groups: ["Sales"] });
  });

  it("uses tid:oid for Entra and enforces the multi-tenant allow-list", () => {
    const entra = {
      ...base,
      type: "ENTRA_ID" as const,
      entra: { tenancy: "MULTI_TENANT" as const, tenantId: "organizations", allowedTenantIds: ["11111111-1111-1111-1111-111111111111"] },
    };
    const claims = { sub: "pairwise", oid: "o1", tid: "11111111-1111-1111-1111-111111111111", iss: "", aud: "", iat: 0, exp: 0 };
    expect(upstreamSubject(entra, claims)).toBe("11111111-1111-1111-1111-111111111111:o1");
    expect(tenantAllowed(entra, claims)).toBe(true);
    expect(tenantAllowed(entra, { ...claims, tid: "22222222-2222-2222-2222-222222222222" })).toBe(false);
  });
});
