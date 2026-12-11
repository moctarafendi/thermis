import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { poolConfig } from "../src/lib/prisma.js";

const url = "postgresql://thermis:pw@localhost:5432/thermis";

describe("poolConfig", () => {
  it("never waits forever for a connection (pg's own default is 0 = no limit)", () => {
    const cfg = poolConfig(url);
    expect(cfg.connectionTimeoutMillis).toBe(5_000);
    expect(cfg.max).toBe(10);
    expect(cfg).not.toHaveProperty("statement_timeout");
  });

  it("passes pool size, connect timeout and statement timeout through", () => {
    expect(poolConfig(url, { poolMax: 20, connectTimeoutMs: 2_000, statementTimeoutMs: 15_000 })).toEqual({
      connectionString: url,
      max: 20,
      connectionTimeoutMillis: 2_000,
      statement_timeout: 15_000,
    });
  });
});

describe("loadEnv: database timeouts", () => {
  const required = {
    DATABASE_URL: url,
    THERMIS_ENCRYPTION_KEYS: "k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    INTERNAL_SERVICE_TOKEN: "i".repeat(32),
    TOKEN_HOOK_KEY: "h".repeat(32),
    ADMIN_PORTAL_CLIENT_SECRET: "s".repeat(32),
  };

  it("defaults to 5 s to get a connection and 15 s per statement", () => {
    const env = loadEnv(required);
    expect(env.DATABASE_CONNECT_TIMEOUT_MS).toBe(5_000);
    expect(env.DATABASE_STATEMENT_TIMEOUT_MS).toBe(15_000);
  });

  it("rejects 0, which would mean no limit", () => {
    expect(() => loadEnv({ ...required, DATABASE_CONNECT_TIMEOUT_MS: "0" })).toThrow();
  });
});
