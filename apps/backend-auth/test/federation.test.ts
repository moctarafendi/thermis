import { describe, expect, it } from "vitest";
import { mapProfile, upstreamAddresses } from "../src/domain/federation.js";
import type { ProviderRuntime } from "../src/infrastructure/internal-api.js";

const provider = (type: ProviderRuntime["type"], claimMappings: ProviderRuntime["claimMappings"] = []) =>
  ({ id: "p", slug: "p", name: "P", type, trustEmail: true, claimMappings }) as unknown as ProviderRuntime;

describe("mapProfile with real Microsoft tokens", () => {
  it("Entra ID without an `email` claim falls back to preferred_username (UPN)", () => {
    const p = mapProfile(provider("ENTRA_ID"), { sub: "s", preferred_username: "Budi@AI.astra.co.id", name: "Budi" });
    expect(p.email).toBe("budi@ai.astra.co.id");
    expect(p.email_verified).toBe(true);
  });

  it("Entra ID keeps `email` when present", () => {
    expect(mapProfile(provider("ENTRA_ID"), { email: "budi@ai.astra.co.id", preferred_username: "b123@astra.onmicrosoft.com" }).email).toBe(
      "budi@ai.astra.co.id",
    );
  });

  it("B2C reads `emails[0]`, then `email` (custom policies)", () => {
    expect(mapProfile(provider("AZURE_AD_B2C"), { emails: ["a@affco.co.id"] }).email).toBe("a@affco.co.id");
    expect(mapProfile(provider("AZURE_AD_B2C"), { email: "b@affco.co.id" }).email).toBe("b@affco.co.id");
  });

  it("ignores non-address values and an explicit admin mapping wins", () => {
    expect(mapProfile(provider("ENTRA_ID"), { preferred_username: "not-an-email" }).email).toBeUndefined();
    expect(
      mapProfile(provider("ENTRA_ID", [{ sourceClaim: "mail_custom", targetClaim: "email" }] as never), { preferred_username: "x@y.co" })
        .email,
    ).toBeUndefined();
  });
});

describe("upstreamAddresses", () => {
  it("accepts the typed mail address when the UPN differs", () => {
    const set = upstreamAddresses(
      provider("ENTRA_ID"),
      { email: "budi@ai.astra.co.id", preferred_username: "budi@astra.co.id" },
      "budi@ai.astra.co.id",
    );
    expect(set.has("budi@astra.co.id")).toBe(true);
    expect(set.has("budi@ai.astra.co.id")).toBe(true);
    expect(set.has("someone@else.com")).toBe(false);
  });
});
