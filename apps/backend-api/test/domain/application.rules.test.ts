// Domain rules are pure functions: no database, Hydra or HTTP needed to test them.
import { describe, expect, it } from "vitest";
import type { ApplicationData } from "@thermis/shared";
import type { Application, CatalogReferences, OAuthClient, TokenPolicy } from "../../src/domain/applications/application.js";
import {
  assertCanDisable,
  assertCanEnable,
  assertCanRotateSecret,
  assertCanUpdate,
  credentialFor,
  needsNewKeyCredential,
  resolveReferences,
  usesClientSecret,
} from "../../src/domain/applications/application.rules.js";
import { changesAuthenticationConfig, summarizeChanges } from "../../src/domain/applications/application.snapshot.js";

const policy: TokenPolicy = {
  id: "policy-1",
  name: "Standard",
  accessTokenTtl: 3600,
  idTokenTtl: 3600,
  refreshTokenTtl: 2592000,
  clientCredentialsTtl: 1800,
  issueRefreshToken: true,
  accessTokenStrategy: "opaque",
};

function input(
  overrides: {
    general?: Partial<ApplicationData["general"]>;
    oauth?: Partial<ApplicationData["oauth"]>;
    token?: Partial<ApplicationData["token"]>;
  } = {},
): ApplicationData {
  return {
    general: {
      name: "App",
      description: "",
      type: "WEB",
      owner: "QA",
      businessDomain: "Customer",
      environment: "DEVELOPMENT",
      logoUrl: "",
      ...overrides.general,
    },
    oauth: {
      tokenEndpointAuthMethod: "client_secret_basic",
      grantTypes: ["authorization_code", "refresh_token"],
      redirectUris: ["https://app.example.com/callback"],
      postLogoutRedirectUris: [],
      allowedCorsOrigins: [],
      scopes: ["openid"],
      audiences: [],
      requireConsent: true,
      requirePkce: true,
      jwksUri: "",
      ...overrides.oauth,
    },
    identityProviders: { providerIds: [] },
    token: { claims: [], ...overrides.token },
  } as ApplicationData;
}

const notPortal = { isAdminPortal: false };

const catalog = (over: Partial<CatalogReferences> = {}): CatalogReferences => ({
  scopes: [{ id: "s-openid", name: "openid", apiResource: null }],
  apiResources: [],
  providers: [],
  tokenPolicy: policy,
  ...over,
});

function oauthClient(over: Partial<OAuthClient> = {}): OAuthClient {
  return {
    id: "oc-1",
    hydraClientId: "client-1",
    tokenEndpointAuthMethod: "client_secret_basic",
    grantTypes: [],
    responseTypes: [],
    accessTokenStrategy: "opaque",
    skipConsent: false,
    configHash: null,
    lastSyncedAt: null,
    redirectUris: [],
    postLogoutRedirectUris: [],
    credentials: [],
    ...over,
  };
}

function app(over: Partial<Application> = {}): Application {
  return {
    id: "app-1",
    version: 3,
    status: "ACTIVE",
    statusReason: null,
    name: "App",
    description: null,
    type: "WEB",
    owner: "QA",
    businessDomain: "Customer",
    environment: "DEVELOPMENT",
    logoUrl: null,
    requirePkce: true,
    tokenPolicyId: policy.id,
    accessTokenTtl: null,
    idTokenTtl: null,
    refreshTokenTtl: null,
    issueRefreshToken: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    disabledAt: null,
    oauthClient: oauthClient(),
    tokenPolicy: null,
    scopes: [],
    audiences: [],
    identityProviders: [],
    permissions: [],
    claims: [],
    samlServiceProvider: null,
    ...over,
  };
}

describe("resolveReferences", () => {
  it("applies the token policy defaults", () => {
    const refs = resolveReferences(input(), catalog(), notPortal);
    expect(refs.tokenPolicyId).toBe("policy-1");
    expect(refs.token).toEqual({
      accessTokenTtl: 3600,
      idTokenTtl: 3600,
      refreshTokenTtl: 2592000,
      clientCredentialsTtl: 1800,
      issueRefreshToken: true,
      accessTokenStrategy: "opaque",
    });
  });

  it("uses the access token TTL for client_credentials tokens of M2M apps", () => {
    const refs = resolveReferences(input({ general: { type: "M2M" }, token: { accessTokenTtl: 600 } }), catalog(), notPortal);
    expect(refs.token.clientCredentialsTtl).toBe(600);
  });

  it("never issues refresh tokens without the refresh_token grant", () => {
    const refs = resolveReferences(
      input({ oauth: { grantTypes: ["authorization_code"] }, token: { issueRefreshToken: true } }),
      catalog(),
      notPortal,
    );
    expect(refs.token.issueRefreshToken).toBe(false);
  });

  it("reports every invalid reference at once", () => {
    const data = input({ oauth: { scopes: ["openid", "nope"], audiences: ["r-1"] } });
    try {
      resolveReferences(
        data,
        catalog({ apiResources: [{ id: "r-1", name: "Customer API", audience: "aud", enabled: false }], tokenPolicy: null }),
        notPortal,
      );
      expect.unreachable();
    } catch (err) {
      expect((err as { details: { path: string }[] }).details.map((d) => d.path)).toEqual([
        "oauth.scopes.1",
        "oauth.audiences.0",
        "token.tokenPolicyId",
      ]);
    }
  });
});

describe("local account provider", () => {
  const local = { id: "local", name: "Local Identity", type: "LOCAL" as const, status: "ACTIVE" as const };
  const entra = { id: "entra", name: "Entra", type: "ENTRA_ID" as const, status: "ACTIVE" as const };
  const c = catalog({ providers: [local, entra] });
  const withProviders = (ids: string[]) => ({ ...input(), identityProviders: { providerIds: ids } }) as ApplicationData;

  it("refuses the local account provider outside the admin portal", () => {
    expect(() => resolveReferences(withProviders(["local"]), c, { isAdminPortal: false })).toThrow(
      expect.objectContaining({
        details: [
          {
            path: "identityProviders.providerIds.0",
            message: "'Local Identity' is the local account provider; local accounts can only sign in to the admin portal",
          },
        ],
      }),
    );
  });

  it("accepts the local account provider on the admin portal, and a portal without it", () => {
    expect(resolveReferences(withProviders(["local"]), c, { isAdminPortal: true }).providerIds).toEqual(["local"]);
    expect(resolveReferences(withProviders(["entra"]), c, { isAdminPortal: true }).providerIds).toEqual(["entra"]);
  });
});

describe("unknown-domain provider", () => {
  const prov = (
    id: string,
    type: CatalogReferences["providers"][number]["type"],
    status: CatalogReferences["providers"][number]["status"],
  ) => ({ id, name: id.toUpperCase(), type, status });
  const data = (ids: string[], fallback: string) =>
    ({ ...input(), identityProviders: { providerIds: ids, unknownDomainProviderId: fallback } }) as ApplicationData;
  const pathsOf = (fn: () => unknown) => {
    try {
      fn();
      return [];
    } catch (err) {
      return (err as { details: { path: string; message: string }[] }).details
        .filter((d) => d.path === "identityProviders.unknownDomainProviderId")
        .map((d) => d.message);
    }
  };

  it("refuses the local provider as unknown-domain provider", () => {
    const c = catalog({ providers: [prov("local", "LOCAL", "ACTIVE"), prov("b2c", "AZURE_AD_B2C", "ACTIVE")] });
    expect(pathsOf(() => resolveReferences(data(["local", "b2c"], "local"), c, notPortal))).toEqual([
      "'LOCAL' is the local account provider; unknown e-mail domains cannot go to it",
    ]);
  });

  it("refuses a disabled unknown-domain provider", () => {
    const c = catalog({ providers: [prov("b2c", "AZURE_AD_B2C", "DISABLED")] });
    expect(pathsOf(() => resolveReferences(data(["b2c"], "b2c"), c, notPortal))).toEqual(["'B2C' is disabled"]);
  });

  it("accepts a DRAFT unknown-domain provider", () => {
    const c = catalog({ providers: [prov("b2c", "AZURE_AD_B2C", "DRAFT")] });
    expect(() => resolveReferences(data(["b2c"], "b2c"), c, notPortal)).not.toThrow();
  });
});

describe("application lifecycle rules", () => {
  it("rejects stale versions and type changes", () => {
    expect(() => assertCanUpdate(app(), input(), 2)).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
    expect(() => assertCanUpdate(app(), input({ general: { type: "SPA" } }), 3)).toThrow(
      expect.objectContaining({ code: "VALIDATION_FAILED" }),
    );
  });

  it("does not allow switching between secret and private_key_jwt authentication", () => {
    expect(() => assertCanUpdate(app(), input({ oauth: { tokenEndpointAuthMethod: "private_key_jwt" } }), 3)).toThrow(
      expect.objectContaining({ details: [expect.objectContaining({ path: "oauth.tokenEndpointAuthMethod" })] }),
    );
    expect(() => assertCanUpdate(app(), input({ oauth: { tokenEndpointAuthMethod: "client_secret_post" } }), 3)).not.toThrow();
  });

  it("only disables active and only enables disabled applications", () => {
    expect(() => assertCanDisable(app({ status: "FAILED" }))).toThrow(/Only active/);
    expect(() => assertCanEnable(app({ status: "ACTIVE" }))).toThrow(/Only disabled/);
    expect(() => assertCanEnable(app({ status: "DISABLED" }))).not.toThrow();
  });

  it("rotates secrets only for secret-based clients", () => {
    expect(assertCanRotateSecret(app()).id).toBe("oc-1");
    expect(() => assertCanRotateSecret(app({ oauthClient: oauthClient({ tokenEndpointAuthMethod: "none" }) }))).toThrow(/Public clients/);
    expect(() => assertCanRotateSecret(app({ oauthClient: null }))).toThrow(/no OAuth client/);
  });
});

describe("credentials", () => {
  it("describes the credential for each authentication method", () => {
    expect(usesClientSecret("client_secret_post")).toBe(true);
    expect(usesClientSecret("none")).toBe(false);
    expect(credentialFor(input({ oauth: { tokenEndpointAuthMethod: "none" } }))).toMatchObject({
      kind: "CLIENT_SECRET",
      status: "REVOKED",
    });
    expect(credentialFor(input({ oauth: { tokenEndpointAuthMethod: "private_key_jwt", jwksUri: "https://app/jwks" } }))).toEqual({
      kind: "PRIVATE_KEY_JWT",
      jwksUri: "https://app/jwks",
      keyIds: [],
    });
  });

  it("records a new key credential only when the key set changed", () => {
    const pkj = input({ oauth: { tokenEndpointAuthMethod: "private_key_jwt", jwksUri: "https://app/jwks" } });
    const current = {
      id: "c1",
      kind: "PRIVATE_KEY_JWT" as const,
      status: "ACTIVE" as const,
      jwksUri: "https://app/jwks",
      keyIds: [],
      createdAt: new Date(),
      supersededAt: null,
    };
    expect(needsNewKeyCredential(oauthClient({ credentials: [current] }), pkj)).toBe(false);
    expect(needsNewKeyCredential(oauthClient({ credentials: [{ ...current, jwksUri: "https://old/jwks" }] }), pkj)).toBe(true);
    expect(needsNewKeyCredential(oauthClient(), input())).toBe(false);
  });
});

describe("change summaries", () => {
  it("summarizes changed roots and flags token configuration changes", () => {
    expect(summarizeChanges([])).toBe("No effective changes");
    expect(summarizeChanges([{ path: "name" }, { path: "hydra.redirect_uris.0" }])).toBe("Updated name, hydra.redirect_uris");
    expect(changesAuthenticationConfig([{ path: "hydra.skip_consent" }])).toBe(true);
    expect(changesAuthenticationConfig([{ path: "name" }])).toBe(false);
  });
});
