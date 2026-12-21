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
    expect(loadEnv({ ...required, PASSWORD_HISTORY_API_SECRET: "duende-secret-key" }).PASSWORD_HISTORY_API_SECRET).toBe(
      "duende-secret-key",
    );
  });
});

describe("loadEnv: gateway token cache revocation markers", () => {
  it("are off unless TOKEN_CACHE_STORE_URL is set (empty counts as unset)", () => {
    const env = loadEnv({ ...required, TOKEN_CACHE_STORE_URL: "", TOKEN_CACHE_KEY_SECRET: "" });
    expect([env.TOKEN_CACHE_STORE_URL, env.TOKEN_CACHE_KEY_SECRET]).toEqual([undefined, undefined]);
  });

  it("need the gateway's key secret (at least 16 characters) with a store URL", () => {
    expect(() => loadEnv({ ...required, TOKEN_CACHE_STORE_URL: "redis://:pw@redis:6379/0" })).toThrow(/TOKEN_CACHE_KEY_SECRET/);
    expect(() => loadEnv({ ...required, TOKEN_CACHE_STORE_URL: "redis://:pw@redis:6379/0", TOKEN_CACHE_KEY_SECRET: "short" })).toThrow(
      /TOKEN_CACHE_KEY_SECRET/,
    );
    expect(
      loadEnv({ ...required, TOKEN_CACHE_STORE_URL: "redis://:pw@redis:6379/0", TOKEN_CACHE_KEY_SECRET: "x".repeat(32) })
        .TOKEN_CACHE_STORE_URL,
    ).toBe("redis://:pw@redis:6379/0");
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

describe("loadEnv: local-account lockout and password history validity", () => {
  it("defaults to 5 attempts, 15 minutes and 2 months (the values that were fixed in code)", () => {
    const env = loadEnv(required);
    expect([env.LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS, env.LOCAL_ACCOUNT_LOCKOUT_MINUTES, env.PASSWORD_HISTORY_VALID_MONTHS]).toEqual([5, 15, 2]);
  });

  it("takes configured values and refuses 0", () => {
    const env = loadEnv({
      ...required,
      LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS: "3",
      LOCAL_ACCOUNT_LOCKOUT_MINUTES: "60",
      PASSWORD_HISTORY_VALID_MONTHS: "6",
    });
    expect([env.LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS, env.LOCAL_ACCOUNT_LOCKOUT_MINUTES, env.PASSWORD_HISTORY_VALID_MONTHS]).toEqual([3, 60, 6]);
    expect(() => loadEnv({ ...required, LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS: "0" })).toThrow(/LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS/);
    expect(() => loadEnv({ ...required, LOCAL_ACCOUNT_LOCKOUT_MINUTES: "0" })).toThrow(/LOCAL_ACCOUNT_LOCKOUT_MINUTES/);
    expect(() => loadEnv({ ...required, PASSWORD_HISTORY_VALID_MONTHS: "0" })).toThrow(/PASSWORD_HISTORY_VALID_MONTHS/);
  });
});

describe("loadEnv: LOCAL_ACCOUNT_MFA", () => {
  it("defaults to required, accepts off and refuses anything else", () => {
    expect(loadEnv(required).LOCAL_ACCOUNT_MFA).toBe("required");
    expect(loadEnv({ ...required, LOCAL_ACCOUNT_MFA: "off" }).LOCAL_ACCOUNT_MFA).toBe("off");
    expect(() => loadEnv({ ...required, LOCAL_ACCOUNT_MFA: "optional" })).toThrow(/LOCAL_ACCOUNT_MFA/);
  });
});

describe("loadEnv: NODE_ENV=production on every server", () => {
  const prod = { ...required, NODE_ENV: "production" };
  it("accepts an https portal origin, and http only for localhost (local Docker stack, load tests)", () => {
    expect(loadEnv({ ...prod, PORTAL_ORIGIN: "https://stg-thermis.astra.co.id" }).PORTAL_ORIGIN).toBe("https://stg-thermis.astra.co.id");
    expect(loadEnv({ ...prod, PORTAL_ORIGIN: "http://localhost:3000" }).PORTAL_ORIGIN).toBe("http://localhost:3000");
    expect(loadEnv({ ...prod, PORTAL_ORIGIN: "http://127.0.0.1:3000" }).PORTAL_ORIGIN).toBe("http://127.0.0.1:3000");
  });

  it("refuses an http portal origin on a real host name, and ALLOW_INSECURE_DISCOVERY", () => {
    expect(() => loadEnv({ ...prod, PORTAL_ORIGIN: "http://dev-thermis.astra.co.id" })).toThrow(/PORTAL_ORIGIN/);
    expect(() => loadEnv({ ...prod, PORTAL_ORIGIN: "http://localhost.evil.test" })).toThrow(/PORTAL_ORIGIN/);
    expect(() => loadEnv({ ...prod, PORTAL_ORIGIN: "https://x.test", ALLOW_INSECURE_DISCOVERY: "true" })).toThrow(
      /ALLOW_INSECURE_DISCOVERY/,
    );
  });
});

describe("loadEnv: rate limits, schedules and timeouts", () => {
  it("defaults to the values that were fixed in code", () => {
    expect(loadEnv(required)).toMatchObject({
      ADMIN_AUTH_RATE_LIMIT_MAX: 30,
      ADMIN_AUTH_RATE_LIMIT_WINDOW_SECONDS: 60,
      SENSITIVE_RATE_LIMIT_MAX: 30,
      SENSITIVE_RATE_LIMIT_WINDOW_SECONDS: 60,
      PROVIDER_CHECK_RATE_LIMIT_MAX: 20,
      PROVIDER_CHECK_RATE_LIMIT_WINDOW_SECONDS: 60,
      ADMIN_LOGIN_TRANSACTION_SECONDS: 600,
      RECONCILIATION_INTERVAL_MINUTES: 10,
      DIRECTORY_LOOKUP_TIMEOUT_MS: 5000,
    });
  });

  it("refuses 0 and out-of-range values", () => {
    expect(() => loadEnv({ ...required, ADMIN_AUTH_RATE_LIMIT_MAX: "0" })).toThrow(/ADMIN_AUTH_RATE_LIMIT_MAX/);
    expect(() => loadEnv({ ...required, SENSITIVE_RATE_LIMIT_WINDOW_SECONDS: "0" })).toThrow(/SENSITIVE_RATE_LIMIT_WINDOW_SECONDS/);
    expect(() => loadEnv({ ...required, RECONCILIATION_INTERVAL_MINUTES: "0" })).toThrow(/RECONCILIATION_INTERVAL_MINUTES/);
    expect(() => loadEnv({ ...required, ADMIN_LOGIN_TRANSACTION_SECONDS: "7200" })).toThrow(/ADMIN_LOGIN_TRANSACTION_SECONDS/);
    expect(() => loadEnv({ ...required, DIRECTORY_LOOKUP_TIMEOUT_MS: "100" })).toThrow(/DIRECTORY_LOOKUP_TIMEOUT_MS/);
  });
});
