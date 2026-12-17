// Catalog rules are pure functions: no database needed.
import { describe, expect, it } from "vitest";
import type { ApiResourceWithUsage, ScopeWithUsage, TokenPolicyWithUsage } from "../../src/domain/catalog/catalog.js";
import {
  assertCanDeletePolicy,
  assertCanDeleteResource,
  assertCanDeleteScope,
  assertCanUpdateResource,
  assertCanUpdateScope,
  policySnapshot,
  resourceSnapshot,
  scopeSnapshot,
} from "../../src/domain/catalog/catalog.rules.js";
import { AppError } from "../../src/lib/errors.js";

const now = new Date();
const scope = (over: Partial<ScopeWithUsage> = {}): ScopeWithUsage => ({
  id: "s1",
  name: "orders.read",
  displayName: "Read orders",
  description: null,
  kind: "RESOURCE",
  apiResourceId: "r1",
  claims: [],
  system: false,
  showInConsent: true,
  createdAt: now,
  updatedAt: now,
  applicationCount: 0,
  ...over,
});
const resource = (over: Partial<ApiResourceWithUsage> = {}): ApiResourceWithUsage => ({
  id: "r1",
  name: "Orders",
  audience: "https://orders.example.com",
  description: null,
  enabled: true,
  createdAt: now,
  updatedAt: now,
  applicationCount: 0,
  scopeCount: 0,
  ...over,
});
const policy = (over: Partial<TokenPolicyWithUsage> = {}): TokenPolicyWithUsage => ({
  id: "p1",
  name: "Short",
  description: null,
  accessTokenTtl: 600,
  idTokenTtl: 600,
  refreshTokenTtl: 3600,
  clientCredentialsTtl: 600,
  issueRefreshToken: true,
  accessTokenStrategy: "opaque",
  system: false,
  createdAt: now,
  updatedAt: now,
  applicationCount: 0,
  ...over,
});

const conflict = (fn: () => void, message: string) => {
  expect(fn).toThrow(AppError);
  expect(fn).toThrow(message);
};

describe("scopes", () => {
  it("cannot be renamed while applications use them", () => {
    conflict(
      () => assertCanUpdateScope(scope({ applicationCount: 2 }), { name: "orders.all", kind: "RESOURCE" }),
      "cannot be renamed (clients reference it by name)",
    );
    expect(() => assertCanUpdateScope(scope({ applicationCount: 2 }), { name: "orders.read", kind: "RESOURCE" })).not.toThrow();
    expect(() => assertCanUpdateScope(scope(), { name: "orders.all", kind: "RESOURCE" })).not.toThrow();
  });

  it("keeps built-in scopes fixed", () => {
    const openid = scope({ name: "openid", kind: "IDENTITY", system: true, apiResourceId: null });
    conflict(
      () => assertCanUpdateScope(openid, { name: "openid", kind: "RESOURCE" }),
      "Built-in OpenID Connect scopes cannot be renamed or change kind",
    );
    conflict(
      () => assertCanUpdateScope(openid, { name: "oid", kind: "IDENTITY" }),
      "Built-in OpenID Connect scopes cannot be renamed or change kind",
    );
    expect(() => assertCanUpdateScope(openid, { name: "openid", kind: "IDENTITY" })).not.toThrow();
    conflict(() => assertCanDeleteScope(openid), "Built-in OpenID Connect scopes cannot be deleted");
  });

  it("cannot be deleted while applications use them", () => {
    conflict(
      () => assertCanDeleteScope(scope({ applicationCount: 3 })),
      "Scope is allowed for 3 application(s); remove it from them first",
    );
    expect(() => assertCanDeleteScope(scope())).not.toThrow();
  });

  it("snapshots the stored scope in the input shape", () => {
    expect(scopeSnapshot(scope())).toEqual({
      name: "orders.read",
      displayName: "Read orders",
      description: "",
      kind: "RESOURCE",
      apiResourceId: "r1",
      claims: [],
      showInConsent: true,
    });
  });
});

describe("API resources", () => {
  it("keep their audience while applications use them", () => {
    conflict(
      () => assertCanUpdateResource(resource({ applicationCount: 1 }), { audience: "https://other.example.com" }),
      "cannot change (it is part of their Hydra configuration)",
    );
    expect(() => assertCanUpdateResource(resource({ applicationCount: 1 }), { audience: "https://orders.example.com" })).not.toThrow();
    expect(() => assertCanUpdateResource(resource(), { audience: "https://other.example.com" })).not.toThrow();
  });

  it("cannot be deleted while used, applications checked first", () => {
    conflict(
      () => assertCanDeleteResource(resource({ applicationCount: 2, scopeCount: 1 })),
      "Resource is an allowed audience of 2 application(s)",
    );
    conflict(() => assertCanDeleteResource(resource({ scopeCount: 1 })), "Delete or reassign the resource's scopes first");
    expect(() => assertCanDeleteResource(resource())).not.toThrow();
  });

  it("snapshots the stored resource in the input shape", () => {
    expect(resourceSnapshot(resource())).toEqual({
      name: "Orders",
      audience: "https://orders.example.com",
      description: "",
      enabled: true,
    });
  });
});

describe("token policies", () => {
  it("protect the default policy and policies in use", () => {
    conflict(() => assertCanDeletePolicy(policy({ system: true })), "The default token policy cannot be deleted");
    conflict(() => assertCanDeletePolicy(policy({ applicationCount: 4 })), "Policy is used by 4 application(s)");
    expect(() => assertCanDeletePolicy(policy())).not.toThrow();
  });

  it("snapshots the stored policy in the input shape", () => {
    expect(policySnapshot(policy())).toEqual({
      name: "Short",
      description: "",
      accessTokenTtl: 600,
      idTokenTtl: 600,
      refreshTokenTtl: 3600,
      clientCredentialsTtl: 600,
      issueRefreshToken: true,
      accessTokenStrategy: "opaque",
    });
  });
});
