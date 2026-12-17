import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import {
  DirectoryLookup,
  lookupRequest,
  odataString,
  type DirectoryTarget,
} from "../src/infrastructure/microsoft-graph/directory-lookup.js";

const entra: DirectoryTarget = {
  providerId: "p1",
  type: "ENTRA_ID",
  clientId: "cid",
  clientSecret: "secret",
  tenantId: "11111111-2222-3333-4444-555555555555",
  cloudInstance: "https://login.microsoftonline.com",
  identityIssuer: null,
};
const b2c: DirectoryTarget = { ...entra, providerId: "p2", type: "AZURE_AD_B2C", identityIssuer: "astraaffco.onmicrosoft.com" };

const filterOf = (url: string) => decodeURIComponent(new URL(url).searchParams.get("$filter")!);

describe("lookupRequest", () => {
  it("queries mail or UPN for workforce tenants", () => {
    const r = lookupRequest(entra, "budi@ai.astra.co.id");
    expect(r.tokenUrl).toBe("https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token");
    expect(r.scope).toBe("https://graph.microsoft.com/.default");
    expect(filterOf(r.usersUrl)).toBe("mail eq 'budi@ai.astra.co.id' or userPrincipalName eq 'budi@ai.astra.co.id'");
  });

  it("queries local-account identities for B2C", () => {
    const r = lookupRequest(b2c, "user@affco.co.id");
    expect(filterOf(r.usersUrl)).toBe(
      "identities/any(c:c/issuerAssignedId eq 'user@affco.co.id' and c/issuer eq 'astraaffco.onmicrosoft.com')",
    );
  });

  it("escapes quotes so the e-mail cannot change the filter (OData injection)", () => {
    expect(odataString("o'neil@x.id")).toBe("'o''neil@x.id'");
    expect(filterOf(lookupRequest(entra, "a' or 1 eq 1 or mail eq 'b@x.id").usersUrl)).toBe(
      "mail eq 'a'' or 1 eq 1 or mail eq ''b@x.id' or userPrincipalName eq 'a'' or 1 eq 1 or mail eq ''b@x.id'",
    );
  });

  it("uses the national-cloud Graph host", () => {
    const r = lookupRequest({ ...entra, cloudInstance: "https://login.microsoftonline.us" }, "a@b.gov");
    expect(r.hosts).toEqual(["login.microsoftonline.us", "graph.microsoft.us"]);
  });
});

describe("DirectoryLookup", () => {
  const res = (status: number, body: unknown) => ({ status, json: async () => body });

  it("reports found / not_found and caches the Graph token", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes("/oauth2/v2.0/token")) return res(200, { access_token: "t", expires_in: 3600 });
      return res(200, { value: url.includes("budi") ? [{ id: "1" }] : [] });
    });
    const lookup = new DirectoryLookup(pino({ level: "silent" }), 5_000, fetcher);
    expect(await lookup.userExists(entra, "budi@ai.astra.co.id")).toBe("found");
    expect(await lookup.userExists(entra, "nobody@ai.astra.co.id")).toBe("not_found");
    expect(fetcher.mock.calls.filter(([u]) => u.includes("/token")).length).toBe(1);
  });

  it("gives every Graph call the DIRECTORY_LOOKUP_TIMEOUT_MS timeout", async () => {
    const fetcher = vi.fn(async (url: string, _init: unknown, _opts: { timeoutMs?: number }) =>
      url.includes("/token") ? res(200, { access_token: "t", expires_in: 3600 }) : res(200, { value: [] }),
    );
    await new DirectoryLookup(pino({ level: "silent" }), 12_000, fetcher).userExists(entra, "x@ai.astra.co.id");
    expect(fetcher.mock.calls.map(([, , opts]) => opts.timeoutMs)).toEqual([12_000, 12_000]);
  });

  it("is 'unavailable' (not 'not_found') when Graph refuses or the token fails", async () => {
    const forbidden = new DirectoryLookup(pino({ level: "silent" }), 5_000, async (url) =>
      url.includes("/token") ? res(200, { access_token: "t" }) : res(403, {}),
    );
    expect(await forbidden.userExists(entra, "budi@ai.astra.co.id")).toBe("unavailable");
    const badSecret = new DirectoryLookup(pino({ level: "silent" }), 5_000, async () => res(401, { error: "invalid_client" }));
    expect(await badSecret.userExists(entra, "budi@ai.astra.co.id")).toBe("unavailable");
  });
});
