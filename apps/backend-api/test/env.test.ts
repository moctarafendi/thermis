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

describe("loadEnv: gateway token cache revocation markers", () => {
  it("are off unless TOKEN_CACHE_STORE_URL is set (empty counts as unset)", () => {
    const env = loadEnv({ ...required, TOKEN_CACHE_STORE_URL: "", TOKEN_CACHE_KEY_SECRET: "" });
    expect([env.TOKEN_CACHE_STORE_URL, env.TOKEN_CACHE_KEY_SECRET]).toEqual([undefined, undefined]);
  });

  it("need the gateway's key secret (at least 16 characters) with a store URL", () => {
    expect(() => loadEnv({ ...required, TOKEN_CACHE_STORE_URL: "redis://:pw@valkey:6379/0" })).toThrow(/TOKEN_CACHE_KEY_SECRET/);
    expect(() => loadEnv({ ...required, TOKEN_CACHE_STORE_URL: "redis://:pw@valkey:6379/0", TOKEN_CACHE_KEY_SECRET: "short" })).toThrow(/TOKEN_CACHE_KEY_SECRET/);
    expect(loadEnv({ ...required, TOKEN_CACHE_STORE_URL: "redis://:pw@valkey:6379/0", TOKEN_CACHE_KEY_SECRET: "x".repeat(32) }).TOKEN_CACHE_STORE_URL).toBe("redis://:pw@valkey:6379/0");
  });
});

describe("loadEnv: data retention", () => {
  it("is on by default: 180 days for AuthEvent, 365 for the other growing tables", () => {
    const env = loadEnv(required);
    expect([env.DATA_RETENTION_ENABLED, env.DATA_RETENTION_SHORT_DAYS, env.DATA_RETENTION_LONG_DAYS]).toEqual([true, 180, 365]);
  });

  it("can be switched off, and refuses periods under 30 days (a typo would delete recent data)", () => {
    expect(loadEnv({ ...required, DATA_RETENTION_ENABLED: "false" }).DATA_RETENTION_ENABLED).toBe(false);
    expect(() => loadEnv({ ...required, DATA_RETENTION_SHORT_DAYS: "0" })).toThrow(/DATA_RETENTION_SHORT_DAYS/);
    expect(() => loadEnv({ ...required, DATA_RETENTION_LONG_DAYS: "7" })).toThrow(/DATA_RETENTION_LONG_DAYS/);
  });
});
