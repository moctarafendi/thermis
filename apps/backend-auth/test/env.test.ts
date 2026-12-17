import { describe, expect, it } from "vitest";
import type { Response } from "express";
import { TransactionStore } from "../src/api/cookies.js";
import { loadEnv } from "../src/env.js";

const required = {
  PUBLIC_URL: "http://login.test",
  HYDRA_ADMIN_URL: "http://hydra:4445",
  INTERNAL_API_URL: "http://api:4001",
  INTERNAL_SERVICE_TOKEN: "x".repeat(32),
  COOKIE_SECRET: Buffer.alloc(32, 7).toString("base64"),
} as NodeJS.ProcessEnv;

describe("loadEnv: sign-in durations", () => {
  it("defaults to 10 minutes for a federated sign-in and 30 for a password reset (the values that were fixed in code)", () => {
    const env = loadEnv(required);
    expect([env.FEDERATION_TRANSACTION_SECONDS, env.PASSWORD_RESET_SECONDS]).toEqual([600, 1800]);
  });

  it("accepts 1 minute to 1 hour and refuses anything else", () => {
    expect(loadEnv({ ...required, FEDERATION_TRANSACTION_SECONDS: "900", PASSWORD_RESET_SECONDS: "3600" })).toMatchObject({
      FEDERATION_TRANSACTION_SECONDS: 900,
      PASSWORD_RESET_SECONDS: 3600,
    });
    expect(() => loadEnv({ ...required, FEDERATION_TRANSACTION_SECONDS: "30" })).toThrow(/FEDERATION_TRANSACTION_SECONDS/);
    expect(() => loadEnv({ ...required, FEDERATION_TRANSACTION_SECONDS: "7200" })).toThrow(/FEDERATION_TRANSACTION_SECONDS/);
    expect(() => loadEnv({ ...required, PASSWORD_RESET_SECONDS: "0" })).toThrow(/PASSWORD_RESET_SECONDS/);
  });
});

describe("federation transaction cookie lifetime", () => {
  it("follows FEDERATION_TRANSACTION_SECONDS for the cookie and the encrypted expiry", async () => {
    const store = new TransactionStore(Buffer.alloc(32, 7).toString("base64"), false, 120);
    let cookie: { name: string; value: string; maxAge: number } | undefined;
    const res = {
      cookie: (name: string, value: string, o: { maxAge: number }) => (cookie = { name, value, maxAge: o.maxAge }),
      clearCookie: () => {},
    } as unknown as Response;
    const state = "s".repeat(32);
    await store.save(res, { challenge: "c", provider: "p", state, nonce: "n", verifier: null });
    expect(cookie!.maxAge).toBe(120_000);
    const before = Date.now();
    const tx = await store.take({ cookies: { [cookie!.name]: cookie!.value } } as never, res, state);
    expect(tx!.expiresAt.getTime()).toBeGreaterThan(before + 110_000);
    expect(tx!.expiresAt.getTime()).toBeLessThanOrEqual(before + 121_000);
  });
});

describe("loadEnv: rate limits and timeouts", () => {
  it("defaults to the values that were fixed in code", () => {
    const env = loadEnv(required);
    expect(env).toMatchObject({
      LOCAL_LOGIN_RATE_LIMIT_MAX: 20,
      LOCAL_LOGIN_RATE_LIMIT_WINDOW_SECONDS: 900,
      IDENTIFY_RATE_LIMIT_MAX: 30,
      IDENTIFY_RATE_LIMIT_WINDOW_SECONDS: 300,
      PASSWORD_HISTORY_RATE_LIMIT_MAX: 300,
      PASSWORD_HISTORY_RATE_LIMIT_WINDOW_SECONDS: 60,
      INTERNAL_API_TIMEOUT_MS: 5000,
      CHANGE_PASSWORD_RETURN_SECONDS: 3600,
    });
  });

  it("refuses 0 (no limit by accident) and absurd windows", () => {
    expect(() => loadEnv({ ...required, IDENTIFY_RATE_LIMIT_MAX: "0" })).toThrow(/IDENTIFY_RATE_LIMIT_MAX/);
    expect(() => loadEnv({ ...required, LOCAL_LOGIN_RATE_LIMIT_WINDOW_SECONDS: "0" })).toThrow(/LOCAL_LOGIN_RATE_LIMIT_WINDOW_SECONDS/);
    expect(() => loadEnv({ ...required, PASSWORD_HISTORY_RATE_LIMIT_WINDOW_SECONDS: "999999" })).toThrow(
      /PASSWORD_HISTORY_RATE_LIMIT_WINDOW_SECONDS/,
    );
    expect(() => loadEnv({ ...required, INTERNAL_API_TIMEOUT_MS: "100" })).toThrow(/INTERNAL_API_TIMEOUT_MS/);
  });
});
