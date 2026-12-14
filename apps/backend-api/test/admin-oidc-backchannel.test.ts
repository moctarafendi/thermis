import { describe, expect, it } from "vitest";
import { backchannelAllowsHttp } from "../src/infrastructure/oidc/openid-admin-oidc-client.js";

describe("admin sign-in back-channel to Hydra", () => {
  it("allows plain http exactly when HYDRA_PUBLIC_URL is http (compose network, local Hydra), whatever NODE_ENV is", () => {
    expect(backchannelAllowsHttp("http://hydra:4446")).toBe(true);
    expect(backchannelAllowsHttp("http://localhost:4446")).toBe(true);
    expect(backchannelAllowsHttp("https://stg-thermis.astra.co.id")).toBe(false);
  });
});
