import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

/** The variables loadEnv requires; everything else has a default. */
const required = {
  DATABASE_URL: "postgresql://thermis:pw@localhost:5432/thermis",
  THERMIS_ENCRYPTION_KEYS: "k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  INTERNAL_SERVICE_TOKEN: "i".repeat(32),
  TOKEN_HOOK_KEY: "h".repeat(32),
  ADMIN_PORTAL_CLIENT_SECRET: "s".repeat(32),
};

describe("loadEnv: PASSWORD_HISTORY_API_SECRET", () => {
  it("treats an empty value (docker-compose `${VAR:-}`) as not set", () => {
    expect(loadEnv({ ...required, PASSWORD_HISTORY_API_SECRET: "" }).PASSWORD_HISTORY_API_SECRET).toBeUndefined();
  });

  it("is optional", () => {
    expect(loadEnv({ ...required }).PASSWORD_HISTORY_API_SECRET).toBeUndefined();
  });

  it("keeps a configured secret", () => {
    expect(loadEnv({ ...required, PASSWORD_HISTORY_API_SECRET: "duende-secret-key" }).PASSWORD_HISTORY_API_SECRET).toBe("duende-secret-key");
  });
});
