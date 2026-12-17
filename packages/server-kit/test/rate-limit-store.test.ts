import type { AddressInfo } from "node:net";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { afterEach, describe, expect, it } from "vitest";
import { createRateLimitStores } from "../src/rate-limit-store";

/** Redis stand-in for the two Lua scripts rate-limit-redis uses (increment and get). */
function fakeRedis() {
  const data = new Map<string, { hits: number; expires: number }>();
  const scripts = new Map<string, string>();
  let down = false;
  return {
    data,
    setDown: (v: boolean) => (down = v),
    on: () => undefined,
    disconnect: () => undefined,
    async call(command: string, ...args: string[]): Promise<unknown> {
      if (down) throw new Error("Connection is closed.");
      if (command === "SCRIPT") {
        const sha = `sha${scripts.size}`;
        scripts.set(sha, args[1]!);
        return sha;
      }
      if (command === "EVALSHA") {
        const [sha, , key, windowMs] = args as [string, string, string, string?];
        const script = scripts.get(sha);
        if (!script) throw new Error("NOSCRIPT");
        const now = Date.now();
        const cur = data.get(key);
        if (script.includes("INCR")) {
          if (!cur || cur.expires <= now) {
            data.set(key, { hits: 1, expires: now + Number(windowMs) });
            return [1, Number(windowMs)];
          }
          cur.hits += 1;
          return [cur.hits, cur.expires - now];
        }
        return cur && cur.expires > now ? [String(cur.hits), cur.expires - now] : [false, -2];
      }
      if (command === "DECR" || command === "DEL") return 1;
      throw new Error(`unexpected command ${command}`);
    },
  };
}

const servers: { close(): void }[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function instance(options: object) {
  const app = express();
  app.use(rateLimit({ windowMs: 60_000, limit: 3, standardHeaders: "draft-8", legacyHeaders: false, ...options }));
  app.get("/", (_req, res) => void res.send("ok"));
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

describe("shared rate-limit store", () => {
  it("without a URL: in-memory counters (no options)", () => {
    const stores = createRateLimitStores({ service: "t" });
    expect(stores.mode).toBe("memory");
    expect(stores.options("login")).toEqual({});
  });

  it("two instances share one limit", async () => {
    const redis = fakeRedis();
    const stores = createRateLimitStores({ url: "redis://redis:6379", service: "auth", createClient: () => redis as never });
    const a = await instance(stores.options("login"));
    const b = await instance(stores.options("login"));
    const statuses = [];
    for (const url of [a, b, a, b, a]) statuses.push((await fetch(url)).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect([...redis.data.keys()].every((k) => k.startsWith("thermis:rl:auth:login:"))).toBe(true);
  });

  it("store down: requests pass (fail open) and the error is reported once", async () => {
    const redis = fakeRedis();
    redis.setDown(true);
    const errors: Error[] = [];
    const stores = createRateLimitStores({
      url: "redis://redis:6379",
      service: "auth",
      createClient: () => redis as never,
      onError: (e) => errors.push(e),
    });
    const url = await instance(stores.options("login"));
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await fetch(url)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    expect(errors.length).toBe(1);
  });
});
