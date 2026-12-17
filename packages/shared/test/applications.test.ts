import { describe, expect, it } from "vitest";
import { applicationInputSchema, checkRedirectUri, checkCorsOrigin } from "../src";

const base = {
  general: { name: "Customer Portal", type: "WEB", owner: "CRM Team", businessDomain: "Customer", environment: "DEVELOPMENT" },
  oauth: {
    tokenEndpointAuthMethod: "client_secret_basic",
    grantTypes: ["authorization_code", "refresh_token"],
    redirectUris: ["https://portal.example.com/callback"],
    scopes: ["openid", "profile", "offline_access"],
  },
  identityProviders: { providerIds: ["7c9e6679-7425-40de-944b-e07fc1f90ae7"] },
} as const;

const errors = (input: unknown) => {
  const r = applicationInputSchema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

describe("application profile rules", () => {
  it("accepts a valid confidential web app", () => {
    expect(errors(base)).toEqual([]);
  });

  it("allows CORS origins for web and SPA apps, but not for native or M2M", () => {
    const cors = ["https://portal.example.com"];
    expect(errors({ ...base, oauth: { ...base.oauth, allowedCorsOrigins: cors } })).toEqual([]);
    expect(
      errors({
        ...base,
        general: { ...base.general, type: "SPA" },
        oauth: { ...base.oauth, tokenEndpointAuthMethod: "none", allowedCorsOrigins: cors },
      }),
    ).toEqual([]);
    const native = errors({
      ...base,
      general: { ...base.general, type: "NATIVE" },
      oauth: { ...base.oauth, tokenEndpointAuthMethod: "none", redirectUris: ["com.example.app:/cb"], allowedCorsOrigins: cors },
    });
    expect(native.join()).toMatch(/allowedCorsOrigins: CORS origins are only available/);
    const m2m = errors({
      general: { ...base.general, type: "M2M" },
      oauth: { tokenEndpointAuthMethod: "client_secret_basic", grantTypes: ["client_credentials"], scopes: [], allowedCorsOrigins: cors },
    });
    expect(m2m.join()).toMatch(/allowedCorsOrigins: CORS origins are only available/);
  });

  it("forbids client secrets for SPAs", () => {
    const e = errors({ ...base, general: { ...base.general, type: "SPA" } });
    expect(e.join()).toMatch(/Public clients/);
  });

  it("forces PKCE for public clients", () => {
    const e = errors({
      ...base,
      general: { ...base.general, type: "NATIVE" },
      oauth: { ...base.oauth, tokenEndpointAuthMethod: "none", requirePkce: false, redirectUris: ["com.example.app:/cb"] },
    });
    expect(e.join()).toMatch(/PKCE is mandatory/);
  });

  it("rejects client_credentials for web apps and auth code for M2M", () => {
    expect(errors({ ...base, oauth: { ...base.oauth, grantTypes: ["authorization_code", "client_credentials"] } }).join()).toMatch(
      /client_credentials/,
    );
    const m2m = errors({
      general: { ...base.general, type: "M2M" },
      oauth: { tokenEndpointAuthMethod: "client_secret_basic", grantTypes: ["authorization_code"], scopes: [] },
    });
    expect(m2m.join()).toMatch(/authorization_code' is not allowed/);
    expect(m2m.join()).toMatch(/client_credentials' is required/);
  });

  it("requires offline_access with refresh_token", () => {
    expect(errors({ ...base, oauth: { ...base.oauth, scopes: ["openid"] } }).join()).toMatch(/offline_access/);
  });

  it("enforces JWKS rules for private_key_jwt", () => {
    const e = errors({ ...base, oauth: { ...base.oauth, tokenEndpointAuthMethod: "private_key_jwt" } });
    expect(e.join()).toMatch(/JWKS/);
    const priv = errors({
      ...base,
      oauth: {
        ...base.oauth,
        tokenEndpointAuthMethod: "private_key_jwt",
        tokenEndpointAuthSigningAlg: "RS256",
        jwks: { keys: [{ kty: "RSA", kid: "k1", n: "x", e: "AQAB", d: "secret" }] },
      },
    });
    expect(priv.join()).toMatch(/public keys only/);
  });
});

describe("unknown-domain provider", () => {
  const A = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const B = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";

  it("rejects an unknown-domain provider that is not assigned", () => {
    expect(errors({ ...base, identityProviders: { providerIds: [A], unknownDomainProviderId: B } })).toEqual([
      "identityProviders.unknownDomainProviderId: Unknown-domain provider must be one of the assigned providers",
    ]);
  });

  it("accepts an unknown-domain provider among the assigned ones", () => {
    const r = applicationInputSchema.safeParse({ ...base, identityProviders: { providerIds: [A, B], unknownDomainProviderId: B } });
    expect(r.success).toBe(true);
    expect(r.success && r.data.identityProviders.unknownDomainProviderId).toBe(B);
  });
});

describe("redirect URI validation", () => {
  it.each([
    ["https://app.example.com/cb", "WEB", "PRODUCTION", true],
    ["http://localhost:3000/cb", "WEB", "DEVELOPMENT", true],
    ["http://localhost:3000/cb", "WEB", "PRODUCTION", false],
    ["https://*.example.com/cb", "WEB", "DEVELOPMENT", false],
    ["https://app.example.com/cb#frag", "SPA", "DEVELOPMENT", false],
    ["https://user:pw@app.example.com/cb", "WEB", "DEVELOPMENT", false],
    ["http://evil.example.com/cb", "WEB", "DEVELOPMENT", false],
    ["https://10.0.0.5/cb", "WEB", "DEVELOPMENT", false],
    ["javascript:alert(1)", "WEB", "DEVELOPMENT", false],
    ["com.example.app:/oauth2redirect", "NATIVE", "PRODUCTION", true],
    ["myapp://callback", "NATIVE", "PRODUCTION", false],
    ["http://127.0.0.1:51004/cb", "NATIVE", "PRODUCTION", true],
    ["http://localhost:51004/cb", "NATIVE", "PRODUCTION", false],
  ] as const)("%s (%s, %s) -> %s", (uri, type, env, ok) => {
    expect(checkRedirectUri(uri, type, env).ok).toBe(ok);
  });

  it("validates CORS origins as bare origins", () => {
    expect(checkCorsOrigin("https://app.example.com", "PRODUCTION").ok).toBe(true);
    expect(checkCorsOrigin("https://app.example.com/path", "PRODUCTION").ok).toBe(false);
    expect(checkCorsOrigin("http://localhost:5173", "PRODUCTION").ok).toBe(false);
  });
});
