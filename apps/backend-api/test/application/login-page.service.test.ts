// Home-realm discovery without the database: a fake repository and a fake Microsoft Graph lookup.
import { describe, expect, it } from "vitest";
import { LoginPageService } from "../../src/application/login-support/login-page.service.js";
import type { DirectoryLookupPort, LoginSupportRepository } from "../../src/application/login-support/ports.js";

const route = {
  isActive: true,
  groupLabel: "AFFCO",
  provider: {
    id: "b2c",
    slug: "affco-b2c",
    type: "AZURE_AD_B2C",
    name: "Affco",
    status: "ACTIVE",
    userLookupEnabled: true,
    passwordResetUrl: null,
    oidc: { clientId: "cid", clientSecretEnvelope: "env" },
    entraId: null,
    azureB2c: { tenantId: "tid", tenantName: "affco" },
    externalId: null,
  },
};

function service() {
  const lookups: string[] = [];
  const repository = { findEmailDomainRoute: async () => route } as unknown as LoginSupportRepository;
  const directory: DirectoryLookupPort = { userExists: async (_t, email) => (lookups.push(email), "found") } as DirectoryLookupPort;
  const svc = new LoginPageService(
    repository,
    { decrypt: () => "secret" } as never,
    directory,
    false,
    { warn: () => undefined } as never,
    "thermis-admin-portal",
  );
  return { svc, lookups };
}

function loginContextService() {
  const provider = (type: string) => ({
    id: type,
    slug: type.toLowerCase(),
    name: type,
    type,
    status: "ACTIVE",
    loginButtonLabel: null,
    isDefault: false,
    activeEmailDomains: 0,
    isUnknownDomainFallback: false,
    passwordResetUrl: null,
  });
  const repository = {
    findLoginContext: async () => ({ application: { clientId: "x" }, providers: [provider("ENTRA_ID"), provider("LOCAL")] }),
  } as unknown as LoginSupportRepository;
  return new LoginPageService(repository, {} as never, {} as never, false, { warn: () => undefined } as never, "thermis-admin-portal");
}

describe("LoginPageService.loginContext", () => {
  it("drops the local account provider for every client except the admin portal", async () => {
    const svc = loginContextService();
    const types = async (client: string) =>
      ((await svc.loginContext(client)) as { providers: { type: string }[] }).providers.map((p) => p.type);
    expect(await types("other-app")).toEqual(["ENTRA_ID"]);
    expect(await types("thermis-admin-portal")).toEqual(["ENTRA_ID", "LOCAL"]);
  });
});

describe("LoginPageService.homeRealm", () => {
  it("asks the directory whether the account exists on the e-mail-first page", async () => {
    const { svc, lookups } = service();
    expect(await svc.homeRealm("Budi@Affco.co.id")).toMatchObject({ result: "ok", lookup: "found", email: "budi@affco.co.id" });
    expect(lookups).toEqual(["budi@affco.co.id"]);
  });

  it("skips the directory when only the domain route is wanted (SSO and callback domain checks)", async () => {
    const { svc, lookups } = service();
    expect(await svc.homeRealm("budi@affco.co.id", { lookup: false })).toMatchObject({
      result: "ok",
      lookup: "skipped",
      provider: { id: "b2c" },
    });
    expect(lookups).toEqual([]);
  });
});
