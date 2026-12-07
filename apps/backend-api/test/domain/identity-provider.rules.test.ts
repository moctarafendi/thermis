// Identity-provider rules are pure functions: no database or network needed.
import { describe, expect, it } from "vitest";
import { identityProviderInputSchema, type IdentityProviderData } from "@thermis/shared";
import { assertProviderCanOwnDomains } from "../../src/domain/identity-providers/email-domain.rules.js";
import type { IdentityProvider } from "../../src/domain/identity-providers/identity-provider.js";
import {
  assertCanCreate,
  assertCanDelete,
  assertCanUpdate,
  authMethodOf,
  callbackUrl,
  configSnapshot,
  isSlugChange,
  localStoreChecks,
  manualScopesCheck,
  overallHealth,
  slugCandidates,
  slugify,
  summarizeProviderChanges,
  type OidcProviderData,
} from "../../src/domain/identity-providers/identity-provider.rules.js";

const parse = (v: Record<string, unknown>): IdentityProviderData => identityProviderInputSchema.parse(v);
const generic = (extra: Record<string, unknown> = {}) => parse({ type: "GENERIC_OIDC", name: "Upstream", issuer: "https://idp.example.com", clientId: "c", clientSecret: "s", ...extra }) as OidcProviderData;
const entra = (extra: Record<string, unknown> = {}) => parse({ type: "ENTRA_ID", name: "Contoso", tenantId: "contoso.com", clientId: "c", clientSecret: "s", ...extra }) as OidcProviderData;

function provider(over: Partial<IdentityProvider> = {}): IdentityProvider {
  return {
    id: "p1",
    version: 2,
    name: "Upstream",
    slug: "upstream",
    type: "GENERIC_OIDC",
    description: null,
    tenant: null,
    status: "ACTIVE",
    loginButtonLabel: null,
    displayOrder: 100,
    trustEmail: false,
    userLookupEnabled: false,
    passwordResetUrl: null,
    changePasswordUrl: null,
    healthStatus: "UNKNOWN",
    lastHealthCheckAt: null,
    updatedAt: new Date(),
    oidc: null,
    entraId: null,
    azureB2c: null,
    externalId: null,
    claimMappings: [],
    applications: [],
    healthChecks: [],
    ...over,
  };
}

describe("creating providers", () => {
  it("allows only one local provider", () => {
    expect(() => assertCanCreate(parse({ type: "LOCAL", name: "Local accounts" }), true)).toThrow("A Local Identity provider already exists");
    expect(() => assertCanCreate(parse({ type: "LOCAL", name: "Local accounts" }), false)).not.toThrow();
  });

  it("requires a client secret for Microsoft providers and confidential generic clients", () => {
    expect(() => assertCanCreate(entra({ clientSecret: undefined }), false)).toThrow(expect.objectContaining({ details: [{ path: "clientSecret", message: "Client secret is required" }] }));
    expect(() => assertCanCreate(generic({ clientSecret: undefined }), false)).toThrow(expect.objectContaining({ code: "VALIDATION_FAILED" }));
    expect(() => assertCanCreate(generic({ clientSecret: undefined, tokenEndpointAuthMethod: "none" }), false)).not.toThrow();
  });

  it("derives slugs and fallback candidates", () => {
    expect(slugify("Contoso AD (Prod)")).toBe("contoso-ad-prod");
    expect(slugCandidates("contoso", 3)).toEqual(["contoso", "contoso-2", "contoso-3"]);
    expect(slugCandidates("", 1)).toEqual(["provider"]);
  });
});

describe("updating and deleting providers", () => {
  it("rejects stale versions and type changes", () => {
    expect(() => assertCanUpdate(provider(), generic(), 1)).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
    expect(() => assertCanUpdate(provider(), entra(), 2)).toThrow(expect.objectContaining({ details: [{ path: "type", message: "The provider type cannot be changed" }] }));
  });

  it("detects slug changes", () => {
    expect(isSlugChange(provider(), generic({ slug: "upstream" }))).toBe(false);
    expect(isSlugChange(provider(), generic({ slug: "renamed" }))).toBe(true);
    expect(isSlugChange(provider(), generic())).toBe(false);
  });

  it("blocks deleting providers that are still in use", () => {
    const used = provider({ applications: [{ application: { id: "a1", name: "App A" } }] });
    expect(() => assertCanDelete(used, [])).toThrow("Provider is assigned to 1 application(s): App A. Unassign it first.");
    expect(() => assertCanDelete(provider(), ["contoso.com"])).toThrow("Provider owns e-mail domains (contoso.com). Remove or remap them first.");
    expect(() => assertCanDelete(provider(), [])).not.toThrow();
  });

  it("never puts the client secret into the history snapshot", () => {
    expect(JSON.stringify(configSnapshot(generic({ clientSecret: "top-secret" }), null))).not.toContain("top-secret");
  });

  it("summarizes changed top-level fields", () => {
    expect(summarizeProviderChanges([])).toBe("No effective changes");
    expect(summarizeProviderChanges([{ path: "name" }, { path: "metadata.issuer" }, { path: "metadata.jwksUri" }])).toBe("Updated name, metadata");
  });
});

describe("health", () => {
  it("rolls checks up into one status", () => {
    expect(overallHealth([{ id: "a", label: "", status: "pass", detail: "" }])).toBe("HEALTHY");
    expect(overallHealth([{ id: "a", label: "", status: "warn", detail: "" }])).toBe("DEGRADED");
    expect(overallHealth([{ id: "a", label: "", status: "warn", detail: "" }, { id: "b", label: "", status: "fail", detail: "" }])).toBe("UNHEALTHY");
  });

  it("warns when the local store has no active accounts", () => {
    expect(localStoreChecks(0, 2)[1]).toMatchObject({ status: "warn", detail: "0 active, 2 temporarily locked" });
    expect(manualScopesCheck(["profile"]).status).toBe("fail");
  });

  it("builds the federation callback URL and auth method", () => {
    expect(callbackUrl("https://login.example.com/", "contoso")).toBe("https://login.example.com/federation/callback/contoso");
    expect(authMethodOf(entra())).toBe("client_secret_post");
    expect(authMethodOf(generic({ tokenEndpointAuthMethod: "client_secret_basic" }))).toBe("client_secret_basic");
  });
});

describe("e-mail domains", () => {
  it("can only be mapped to existing, non-local providers", () => {
    expect(() => assertProviderCanOwnDomains(null)).toThrow(expect.objectContaining({ details: [{ path: "providerId", message: "Identity provider not found" }] }));
    expect(() => assertProviderCanOwnDomains({ type: "LOCAL" })).toThrow(expect.objectContaining({ code: "VALIDATION_FAILED" }));
    expect(() => assertProviderCanOwnDomains({ type: "ENTRA_ID" })).not.toThrow();
  });
});
