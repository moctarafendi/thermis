// The login app's rate limits follow the environment (IDENTIFY_ / LOCAL_LOGIN_ / PASSWORD_HISTORY_RATE_LIMIT_*).
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pino } from "pino";
import { createAuthApp } from "../src/app.js";
import { loadEnv } from "../src/env.js";

const env = loadEnv({
  PUBLIC_URL: "http://login.test",
  HYDRA_ADMIN_URL: "http://hydra:4445",
  INTERNAL_API_URL: "http://api:4001",
  INTERNAL_SERVICE_TOKEN: "x".repeat(32),
  COOKIE_SECRET: Buffer.alloc(32, 7).toString("base64"),
  NODE_ENV: "test",
  IDENTIFY_RATE_LIMIT_MAX: "2",
  LOCAL_LOGIN_RATE_LIMIT_MAX: "3",
  PASSWORD_HISTORY_RATE_LIMIT_MAX: "1",
} as NodeJS.ProcessEnv);

let server: Server;
let base: string;
beforeAll(() => {
  // The limiters run before CSRF checks and handlers, so no Hydra or management API is needed.
  server = createAuthApp({ env, hydra: {} as never, api: {} as never, logger: pino({ level: "silent" }) }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const statuses = async (path: string, n: number) => {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const res = await fetch(base + path, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "x=1",
    });
    out.push(res.status);
  }
  return out;
};

describe("rate limits from the environment", () => {
  it("/login/identify allows IDENTIFY_RATE_LIMIT_MAX requests per window", async () => {
    const s = await statuses("/login/identify", 3);
    expect(s.slice(0, 2)).not.toContain(429);
    expect(s[2]).toBe(429);
  });

  it("/login/local allows LOCAL_LOGIN_RATE_LIMIT_MAX requests per window", async () => {
    const s = await statuses("/login/local", 4);
    expect(s.slice(0, 3)).not.toContain(429);
    expect(s[3]).toBe(429);
  });

  it("/api/PasswordHistory allows PASSWORD_HISTORY_RATE_LIMIT_MAX requests per window", async () => {
    const s = await statuses("/api/PasswordHistory", 2);
    expect(s[0]).not.toBe(429);
    expect(s[1]).toBe(429);
  });
});
