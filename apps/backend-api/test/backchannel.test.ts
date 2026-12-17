import { describe, expect, it } from "vitest";
import { backchannelUrl } from "../src/infrastructure/oidc/backchannel-url.js";

describe("backchannelUrl", () => {
  const internal = "http://hydra:4446";

  it("drops the issuer path prefix: the proxy strips /oidc, Hydra only serves /oauth2/token", () => {
    const issuer = "https://stg-thermis.astra.co.id/oidc";
    expect(backchannelUrl("https://stg-thermis.astra.co.id/oidc/oauth2/token", issuer, internal)).toBe("http://hydra:4446/oauth2/token");
    expect(backchannelUrl("https://stg-thermis.astra.co.id/oidc/.well-known/jwks.json", issuer, internal)).toBe(
      "http://hydra:4446/.well-known/jwks.json",
    );
  });

  it("tolerates a trailing slash on the issuer", () => {
    expect(backchannelUrl("https://h.example/oidc/oauth2/token", "https://h.example/oidc/", internal)).toBe(
      "http://hydra:4446/oauth2/token",
    );
  });

  it("behaves as before for an issuer without a path", () => {
    expect(backchannelUrl("http://localhost:4444/oauth2/token", "http://localhost:4444", internal)).toBe("http://hydra:4446/oauth2/token");
    expect(backchannelUrl("http://localhost:4444/oauth2/token", "http://localhost:4444/", internal)).toBe("http://hydra:4446/oauth2/token");
  });

  it("only strips whole path segments", () => {
    expect(backchannelUrl("https://h.example/oidcx/oauth2/token", "https://h.example/oidc", internal)).toBe(
      "http://hydra:4446/oidcx/oauth2/token",
    );
  });
});
