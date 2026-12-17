// Login-support rules are pure functions: no database or Hydra needed.
import { describe, expect, it } from "vitest";
import { afterFailedSignIn, directoryTargetOf, federatedProfile, localProfile } from "../../src/domain/login/login.js";
import { decideToken } from "../../src/domain/token-hook/token-hook.js";

describe("local-account lockout", () => {
  const now = new Date("2026-01-01T10:00:00Z");
  const policy = { maxFailedSignIns: 5, lockMinutes: 15 };
  it("counts failures and locks on the fifth, resetting the counter", () => {
    expect(afterFailedSignIn(0, now, policy)).toEqual({ failedAttempts: 1, lockedUntil: null, locked: false });
    expect(afterFailedSignIn(3, now, policy)).toEqual({ failedAttempts: 4, lockedUntil: null, locked: false });
    expect(afterFailedSignIn(4, now, policy)).toEqual({ failedAttempts: 0, lockedUntil: new Date("2026-01-01T10:15:00Z"), locked: true });
  });
  it("follows the configured attempts and lock duration", () => {
    const strict = { maxFailedSignIns: 3, lockMinutes: 60 };
    expect(afterFailedSignIn(1, now, strict).locked).toBe(false);
    expect(afterFailedSignIn(2, now, strict)).toEqual({ failedAttempts: 0, lockedUntil: new Date("2026-01-01T11:00:00Z"), locked: true });
  });
});

describe("profile of a subject", () => {
  it("prefers the stored upstream profile", () => {
    expect(federatedProfile({ profileClaims: { email: "a@x", groups: ["g"] }, email: "other@x", displayName: "A" })).toEqual({
      email: "a@x",
      groups: ["g"],
    });
  });
  it("falls back to e-mail and name for old rows", () => {
    expect(federatedProfile({ profileClaims: null, email: "a@x", displayName: "A" })).toEqual({
      email: "a@x",
      email_verified: false,
      preferred_username: "a@x",
      name: "A",
    });
    expect(federatedProfile({ profileClaims: null, email: null, displayName: null })).toEqual({});
  });
  it("marks a local account's e-mail as verified", () => {
    expect(localProfile({ email: "l@x", displayName: "L" })).toEqual({
      email: "l@x",
      email_verified: true,
      name: "L",
      preferred_username: "l@x",
    });
  });
});

describe("directory lookup target", () => {
  const decrypt = (e: string) => `secret-of-${e}`;
  const base = { id: "p1", oidc: { clientId: "c", clientSecretEnvelope: "env" }, entraId: null, azureB2c: null, externalId: null };
  it("needs a client secret and a single directory", () => {
    expect(directoryTargetOf({ ...base, oidc: { clientId: "c", clientSecretEnvelope: null } }, decrypt)).toBeNull();
    expect(directoryTargetOf(base, decrypt)).toBeNull(); // generic provider
    expect(
      directoryTargetOf(
        { ...base, entraId: { tenantId: "organizations", tenancy: "MULTI_TENANT", cloudInstance: "https://login.microsoftonline.com" } },
        decrypt,
      ),
    ).toBeNull();
  });
  it("builds the target per Microsoft provider type", () => {
    expect(
      directoryTargetOf(
        { ...base, entraId: { tenantId: "t1", tenancy: "SINGLE_TENANT", cloudInstance: "https://login.microsoftonline.us" } },
        decrypt,
      ),
    ).toEqual({
      providerId: "p1",
      clientId: "c",
      clientSecret: "secret-of-env",
      type: "ENTRA_ID",
      tenantId: "t1",
      cloudInstance: "https://login.microsoftonline.us",
      identityIssuer: null,
    });
    expect(directoryTargetOf({ ...base, azureB2c: { tenantId: "t2", tenantName: "contoso" } }, decrypt)).toMatchObject({
      type: "AZURE_AD_B2C",
      identityIssuer: "contoso.onmicrosoft.com",
    });
    expect(directoryTargetOf({ ...base, externalId: { tenantId: "t3", tenantSubdomain: "fabrikam" } }, decrypt)).toMatchObject({
      type: "ENTRA_EXTERNAL_ID",
      identityIssuer: "fabrikam.onmicrosoft.com",
    });
  });
});

describe("token hook decision", () => {
  const session = { accessExtra: { keep: 1 }, idTokenExt: { idkeep: 2 } };
  const policy = {
    applicationId: "a",
    status: "ACTIVE",
    permissions: ["p:1"],
    staticClaims: [
      { claimName: "s", value: "v", target: "ACCESS_TOKEN" },
      { claimName: "i", value: "x", target: "ID_TOKEN" },
    ],
  };
  it("denies tokens of a disabled application and leaves unknown clients alone", () => {
    expect(decideToken({ ...policy, status: "DISABLED" }, "client_credentials", session)).toEqual({ kind: "deny" });
    expect(decideToken(null, "client_credentials", session)).toEqual({ kind: "unchanged" });
  });
  it("adds permissions always and static claims for client_credentials only", () => {
    expect(decideToken(policy, "client_credentials", session)).toEqual({
      kind: "claims",
      accessToken: { keep: 1, permissions: ["p:1"], s: "v" },
      idToken: { idkeep: 2 },
    });
    expect(decideToken(policy, "authorization_code", session)).toEqual({
      kind: "claims",
      accessToken: { keep: 1, permissions: ["p:1"] },
      idToken: { idkeep: 2 },
    });
    expect(decideToken({ ...policy, permissions: [] }, "refresh_token", session)).toEqual({
      kind: "claims",
      accessToken: { keep: 1 },
      idToken: { idkeep: 2 },
    });
  });
});
