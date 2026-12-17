import { describe, expect, it } from "vitest";
import {
  MESSAGES,
  decideHomeRealm,
  isB2cForgotPassword,
  passwordResetTarget,
  sessionDomainAllowed,
  usesHomeRealmDiscovery,
} from "../src/domain/home-realm.js";
import type { HomeRealmResult } from "../src/infrastructure/internal-api.js";

const AAD = {
  id: "aad",
  slug: "astra-aad",
  name: "Astra AD",
  type: "ENTRA_ID",
  label: "Astra",
  isDefault: true,
  hasEmailDomains: true,
  unknownDomainFallback: false,
  passwordResetUrl: null,
};
const B2C = {
  id: "b2c",
  slug: "astra-b2c",
  name: "Affco",
  type: "AZURE_AD_B2C",
  label: "Affco",
  isDefault: false,
  hasEmailDomains: true,
  unknownDomainFallback: false,
  passwordResetUrl: null,
};
const LOCAL = {
  id: "loc",
  slug: "local",
  name: "Local",
  type: "LOCAL",
  label: "Sign in",
  isDefault: false,
  hasEmailDomains: false,
  unknownDomainFallback: false,
  passwordResetUrl: null,
};
const B2C_FALLBACK = { ...B2C, unknownDomainFallback: true, passwordResetUrl: "https://b2c.test/reset" };

const ok = (over: Partial<Extract<HomeRealmResult, { result: "ok" }>> = {}): HomeRealmResult => ({
  result: "ok",
  email: "budi@ai.astra.co.id",
  provider: { id: "aad", slug: "astra-aad", type: "ENTRA_ID", name: "Astra AD" },
  lookup: "found",
  passwordResetUrl: "https://passwordreset.microsoftonline.com/",
  groupLabel: "AIHO-SO",
  ...over,
});

describe("decideHomeRealm (port of Duende Login.OnPost)", () => {
  it("rejects an invalid e-mail", () => {
    expect(decideHomeRealm({ result: "invalid_email" }, [AAD], "login", "budi")).toMatchObject({
      kind: "error",
      message: MESSAGES.invalidEmail,
    });
  });

  it("rejects an unregistered / inactive domain when the app has no local accounts", () => {
    expect(decideHomeRealm({ result: "unknown_domain" }, [AAD, B2C], "login", "x@gmail.com")).toMatchObject({
      kind: "error",
      message: MESSAGES.invalidDomain,
    });
  });

  it("always refuses a deactivated domain, even when local accounts are allowed", () => {
    expect(decideHomeRealm({ result: "inactive_domain" }, [AAD, LOCAL], "login", "x@old.astra.co.id")).toMatchObject({
      kind: "error",
      message: MESSAGES.invalidDomain,
    });
  });

  it("falls back to the local password step for unregistered domains when local accounts are allowed", () => {
    expect(decideHomeRealm({ result: "unknown_domain" }, [AAD, LOCAL], "login", " Admin@Thermis.Local ")).toEqual({
      kind: "local",
      email: "admin@thermis.local",
    });
    expect(decideHomeRealm({ result: "unknown_domain" }, [AAD, LOCAL], "forgot", "admin@thermis.local")).toMatchObject({
      kind: "error",
      message: MESSAGES.localReset,
    });
  });

  it("AIHO-SO domain -> Azure AD with login_hint", () => {
    expect(decideHomeRealm(ok(), [AAD, B2C], "login", "budi@ai.astra.co.id")).toEqual({
      kind: "federate",
      slug: "astra-aad",
      loginHint: "budi@ai.astra.co.id",
      providerId: "aad",
    });
  });

  it("other domains -> B2C", () => {
    const hr = ok({
      email: "user@affco.co.id",
      provider: { id: "b2c", slug: "astra-b2c", type: "AZURE_AD_B2C", name: "Affco" },
      groupLabel: "AFFCO",
    });
    expect(decideHomeRealm(hr, [AAD, B2C], "login", "user@affco.co.id")).toMatchObject({ kind: "federate", slug: "astra-b2c" });
  });

  it("refuses a domain whose provider is not assigned to this application", () => {
    expect(decideHomeRealm(ok(), [B2C], "login", "budi@ai.astra.co.id")).toMatchObject({ kind: "error", message: MESSAGES.notAllowed });
  });

  it("stops when the directory says the account does not exist, fails open when the lookup is unavailable", () => {
    expect(decideHomeRealm(ok({ lookup: "not_found" }), [AAD], "login", "x@ai.astra.co.id")).toMatchObject({
      kind: "error",
      message: MESSAGES.notFound,
    });
    expect(decideHomeRealm(ok({ lookup: "unavailable" }), [AAD], "login", "x@ai.astra.co.id")).toMatchObject({ kind: "federate" });
    expect(decideHomeRealm(ok({ lookup: "skipped" }), [AAD], "login", "x@ai.astra.co.id")).toMatchObject({ kind: "federate" });
  });

  it("forgot password -> the provider's reset page, or an error if none is configured", () => {
    expect(decideHomeRealm(ok(), [AAD], "forgot", "budi@ai.astra.co.id")).toEqual({
      kind: "reset",
      url: "https://passwordreset.microsoftonline.com/",
      providerId: "aad",
    });
    expect(decideHomeRealm(ok({ passwordResetUrl: null }), [AAD], "forgot", "budi@ai.astra.co.id")).toMatchObject({
      kind: "error",
      message: MESSAGES.noReset,
    });
    expect(decideHomeRealm(ok({ lookup: "not_found" }), [AAD], "forgot", "budi@ai.astra.co.id")).toMatchObject({
      kind: "error",
      message: MESSAGES.notFound,
    });
  });
});

describe("decideHomeRealm with an unknown-domain provider", () => {
  it("unregistered domain goes to the unknown-domain provider with login_hint", () => {
    const expected = { kind: "federate", slug: "astra-b2c", loginHint: "budi@vendorx.com", providerId: "b2c" };
    expect(decideHomeRealm({ result: "unknown_domain" }, [AAD, B2C_FALLBACK], "login", " Budi@VendorX.com ")).toEqual(expected);
    expect(decideHomeRealm({ result: "unknown_domain" }, [AAD, B2C_FALLBACK, LOCAL], "login", "budi@vendorx.com")).toEqual(expected);
  });

  it("forgot password for an unregistered domain goes to the unknown-domain provider's reset page", () => {
    const d = decideHomeRealm({ result: "unknown_domain" }, [AAD, B2C_FALLBACK, LOCAL], "forgot", "Budi@VendorX.com");
    expect(d).toMatchObject({ kind: "reset", providerId: "b2c" });
    expect(d.kind === "reset" && d.url).toContain("login_hint=budi%40vendorx.com");
    const none = { ...B2C_FALLBACK, passwordResetUrl: null };
    expect(decideHomeRealm({ result: "unknown_domain" }, [AAD, none, LOCAL], "forgot", "budi@vendorx.com")).toMatchObject({
      kind: "error",
      message: MESSAGES.noReset,
      reason: "password_reset_not_configured",
    });
  });

  it("without an unknown-domain provider an unregistered domain behaves as before", () => {
    expect(decideHomeRealm({ result: "unknown_domain" }, [AAD, B2C, LOCAL], "login", "budi@vendorx.com")).toEqual({
      kind: "local",
      email: "budi@vendorx.com",
    });
    expect(decideHomeRealm({ result: "unknown_domain" }, [AAD, B2C], "login", "budi@vendorx.com")).toMatchObject({
      kind: "error",
      message: MESSAGES.invalidDomain,
    });
  });

  it("an inactive domain is refused even with an unknown-domain provider", () => {
    expect(decideHomeRealm({ result: "inactive_domain" }, [AAD, B2C_FALLBACK, LOCAL], "login", "x@old.astra.co.id")).toMatchObject({
      kind: "error",
      message: MESSAGES.invalidDomain,
    });
  });
});

describe("sessionDomainAllowed (SSO session and federation callback)", () => {
  const OTHER = { ...LOCAL, id: "oidc", slug: "other", type: "GENERIC_OIDC" };
  const vendor = { result: "unknown_domain" } as const;

  it("allows a provider that is not assigned (the provider check is done elsewhere)", () => {
    expect(sessionDomainAllowed(vendor, [AAD, LOCAL], "b2c")).toBe(true);
  });

  it("allows a provider without e-mail domains: it is chosen by button and never limited by domain", () => {
    expect(sessionDomainAllowed(vendor, [AAD, OTHER], "oidc")).toBe(true);
  });

  it("allows an identity without e-mail and an unusable e-mail", () => {
    expect(sessionDomainAllowed(null, [AAD, B2C], "b2c")).toBe(true);
    expect(sessionDomainAllowed({ result: "invalid_email" }, [AAD, B2C], "b2c")).toBe(true);
  });

  it("allows a domain registered to the identity's own provider", () => {
    const hr = ok({ email: "u@affco.co.id", provider: { id: "b2c", slug: "astra-b2c", type: "AZURE_AD_B2C", name: "Affco" } });
    expect(sessionDomainAllowed(hr, [AAD, B2C], "b2c")).toBe(true);
  });

  it("allows an unregistered domain at the application's unknown-domain provider", () => {
    expect(sessionDomainAllowed(vendor, [AAD, B2C_FALLBACK], "b2c")).toBe(true);
  });

  it("refuses an unregistered domain at a provider that is not the unknown-domain provider", () => {
    expect(sessionDomainAllowed(vendor, [AAD, B2C], "b2c")).toBe(false);
    expect(sessionDomainAllowed(vendor, [AAD, B2C_FALLBACK], "aad")).toBe(false);
  });

  it("refuses a domain registered to another provider", () => {
    expect(sessionDomainAllowed(ok(), [AAD, B2C_FALLBACK], "b2c")).toBe(false);
  });

  it("refuses an inactive domain", () => {
    expect(sessionDomainAllowed({ result: "inactive_domain" }, [AAD, B2C_FALLBACK], "b2c")).toBe(false);
  });
});

describe("password reset helpers", () => {
  it("adds login_hint to B2C reset flows only", () => {
    const b2c =
      "https://astraaffco.b2clogin.com/astraaffco.onmicrosoft.com/oauth2/v2.0/authorize?p=B2C_1_reset&client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A3001%2Flogin%2Fpassword-reset%2Freturn&response_type=id_token&scope=openid&nonce=1";
    expect(new URL(passwordResetTarget(b2c, "AZURE_AD_B2C", "u@affco.co.id")).searchParams.get("login_hint")).toBe("u@affco.co.id");
    expect(passwordResetTarget("https://passwordreset.microsoftonline.com/", "ENTRA_ID", "u@x.id")).toBe(
      "https://passwordreset.microsoftonline.com/",
    );
  });

  it("recognises the B2C 'forgot password' error code", () => {
    expect(isB2cForgotPassword("AZURE_AD_B2C", "AADB2C90118: The user has forgotten their password.")).toBe(true);
    expect(isB2cForgotPassword("ENTRA_ID", "AADB2C90118")).toBe(false);
  });

  it("uses the e-mail-first page only when a provider owns a domain", () => {
    expect(usesHomeRealmDiscovery([LOCAL])).toBe(false);
    expect(usesHomeRealmDiscovery([LOCAL, AAD])).toBe(true);
  });
});
