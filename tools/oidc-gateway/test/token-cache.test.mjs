import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { configFromEnv, createGateway } from "../server.mjs";
import { createRespClient, encodeCommand, parseReply, parseStoreUrl } from "../src/resp-client.mjs";
import { createTokenCache } from "../src/token-cache.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const readText = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });

/**
 * A stand-in for Valkey, used only by these tests: speaks RESP2 for AUTH, SELECT, PING, GET,
 * SET ... PX, DEL. `stall` stops answering; `stop()` closes every connection and the listener.
 */
async function fakeValkey({ password = "" } = {}) {
  const data = new Map(); // key -> { value, expiresAt }
  const commands = [];
  const sockets = new Set();
  const state = { stall: false };
  const reply = (s, v) => {
    if (v === null) return s.write("$-1\r\n");
    if (typeof v === "number") return s.write(`:${v}\r\n`);
    if (v instanceof Error) return s.write(`-${v.message}\r\n`);
    if (v === "OK" || v === "PONG") return s.write(`+${v}\r\n`);
    return s.write(`$${Buffer.byteLength(v)}\r\n${v}\r\n`);
  };
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    let authed = !password;
    let buf = Buffer.alloc(0);
    s.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const parsed = parseReply(buf, 0);
        if (!parsed) break;
        buf = buf.subarray(parsed.next);
        const [name, ...args] = parsed.value;
        const cmd = name.toUpperCase();
        commands.push([cmd, ...args]);
        if (state.stall) continue;
        if (cmd === "AUTH") {
          authed = args.at(-1) === password;
          reply(s, authed ? "OK" : new Error("WRONGPASS invalid password"));
          continue;
        }
        if (!authed) {
          reply(s, new Error("NOAUTH Authentication required."));
          continue;
        }
        if (cmd === "PING" || cmd === "SELECT") reply(s, cmd === "PING" ? "PONG" : "OK");
        else if (cmd === "GET") {
          const e = data.get(args[0]);
          reply(s, e && e.expiresAt > Date.now() ? e.value : null);
        } else if (cmd === "SET") {
          const px = args[2]?.toUpperCase() === "PX" ? Number(args[3]) : Infinity;
          data.set(args[0], { value: args[1], expiresAt: Date.now() + px });
          reply(s, "OK");
        } else if (cmd === "DEL") reply(s, args.reduce((n, k) => n + (data.delete(k) ? 1 : 0), 0));
        else reply(s, new Error(`ERR unknown command '${cmd}'`));
      }
    });
  });
  const port = await listen(server);
  return {
    port,
    data,
    commands,
    state,
    url: (auth = password ? `:${encodeURIComponent(password)}@` : "") => `redis://${auth}127.0.0.1:${port}`,
    stop: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

describe("RESP protocol", () => {
  it("encodes commands as arrays of bulk strings (UTF-8 lengths in bytes)", () => {
    assert.equal(encodeCommand(["SET", "k", "é"]), "*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$2\r\né\r\n");
  });

  it("parses every reply type and waits for incomplete ones", () => {
    const b = (s) => Buffer.from(s);
    assert.deepEqual(parseReply(b("+OK\r\n")), { value: "OK", next: 5 });
    assert.equal(parseReply(b("-ERR nope\r\n")).value.message, "ERR nope");
    assert.equal(parseReply(b(":3\r\n")).value, 3);
    assert.equal(parseReply(b("$-1\r\n")).value, null);
    assert.equal(parseReply(b("$2\r\né\r\n")).value, "é");
    assert.deepEqual(parseReply(b("*2\r\n$1\r\na\r\n:1\r\n")).value, ["a", 1]);
    assert.equal(parseReply(b("$5\r\nab")), null);
    assert.equal(parseReply(b("*2\r\n$1\r\na\r\n")), null);
  });

  it("reads host, port, credentials, database and TLS from the URL", () => {
    assert.deepEqual(parseStoreUrl("rediss://cache-user:p%40ss@valkey.example.com:6380/2"), {
      tls: true,
      host: "valkey.example.com",
      port: 6380,
      username: "cache-user",
      password: "p@ss",
      db: 2,
    });
    assert.equal(parseStoreUrl("redis://localhost").port, 6379);
    assert.throws(() => parseStoreUrl("http://localhost"), /redis:\/\/ or rediss:\/\//);
  });
});

describe("Valkey client", () => {
  let valkey;
  before(async () => (valkey = await fakeValkey({ password: "s3cret-pass" })));
  after(() => valkey.stop());

  it("authenticates, selects the database and runs pipelined commands", async () => {
    const client = createRespClient({ url: `${valkey.url()}/3` });
    const [set, got, missing] = await Promise.all([client.command("SET", "k1", "v1", "PX", 5000), client.command("GET", "k1"), client.command("GET", "nope")]);
    assert.deepEqual([set, got, missing], ["OK", "v1", null]);
    assert.deepEqual(valkey.commands.slice(0, 2), [["AUTH", "s3cret-pass"], ["SELECT", "3"]]);
    assert.equal(await client.command("DEL", "k1", "k2"), 1);
    client.close();
  });

  it("rejects a wrong password and does not keep the connection", async () => {
    const client = createRespClient({ url: valkey.url(":wrong@") });
    await assert.rejects(client.command("GET", "k"), /WRONGPASS/);
    await assert.rejects(client.command("GET", "k"), /WRONGPASS/); // authenticates again, never skips AUTH
    client.close();
  });

  it("times out a server that does not answer, then reconnects", async () => {
    const client = createRespClient({ url: valkey.url(), timeoutMs: 50 });
    valkey.state.stall = true;
    await assert.rejects(client.command("GET", "k"), /timed out/);
    valkey.state.stall = false;
    assert.equal(await client.command("PING"), "PONG");
    client.close();
  });
});

describe("token cache", () => {
  it("is off when asked, and refuses an unknown mode or a store without URL/secret", async () => {
    const off = createTokenCache({ mode: "off" });
    await off.set("introspect", "t", { active: true });
    assert.equal(await off.get("introspect", "t"), null);
    assert.throws(() => createTokenCache({ mode: "redis" }), /off, memory, store/);
    assert.throws(() => createTokenCache({ mode: "store", keySecret: "x".repeat(32) }), /CACHE_STORE_URL/);
    assert.throws(() => createTokenCache({ mode: "store", storeUrl: "redis://localhost", keySecret: "short" }), /CACHE_KEY_SECRET/);
  });

  it("keeps an entry for the TTL and never past the token's exp", async () => {
    let t = 1_000_000;
    const cache = createTokenCache({ mode: "memory", ttlMs: 5_000, now: () => t });
    await cache.set("introspect", "a", { active: true }, (t + 2_000) / 1000); // exp in 2 s < TTL
    await cache.set("introspect", "b", { active: true });
    await cache.set("introspect", "expired", { active: true }, (t - 1) / 1000);
    assert.deepEqual(await cache.get("introspect", "a"), { active: true });
    assert.equal(await cache.get("introspect", "expired"), null);
    t += 2_001;
    assert.equal(await cache.get("introspect", "a"), null);
    assert.deepEqual(await cache.get("introspect", "b"), { active: true });
    t += 3_000;
    assert.equal(await cache.get("introspect", "b"), null);
  });

  it("bounds the number of entries (oldest first)", async () => {
    const cache = createTokenCache({ mode: "memory", maxEntries: 2 });
    for (const t of ["t1", "t2", "t3"]) await cache.set("userinfo", t, { sub: t });
    assert.equal(await cache.get("userinfo", "t1"), null);
    assert.deepEqual(await cache.get("userinfo", "t3"), { sub: "t3" });
  });

  describe("with a store", () => {
    let valkey;
    beforeEach(async () => (valkey = await fakeValkey({ password: "pw-123456" })));
    afterEach(() => valkey.stop());
    const secret = "k".repeat(32);

    it("shares entries between gateway processes without ever storing the token", async () => {
      const podA = createTokenCache({ mode: "store", storeUrl: valkey.url(), keySecret: secret });
      const podB = createTokenCache({ mode: "store", storeUrl: valkey.url(), keySecret: secret });
      await podA.set("introspect", "ory_at_SECRET", { active: true, sub: "u1" });
      assert.deepEqual(await podB.get("introspect", "ory_at_SECRET"), { active: true, sub: "u1" });
      const dump = JSON.stringify([...valkey.data.entries()]);
      assert.ok(!dump.includes("ory_at_SECRET"), "the store must not hold the token");
      assert.match([...valkey.data.keys()][0], /^thermis:tc:v1:introspect:[A-Za-z0-9_-]{43}$/);
      // A revocation in one instance removes the entry from the store, so no other instance gets it from
      // there (an instance that read it itself keeps it in its 1-second memory layer at most).
      await podB.delete("ory_at_SECRET");
      assert.equal(valkey.data.size, 0);
      const podC = createTokenCache({ mode: "store", storeUrl: valkey.url(), keySecret: secret });
      assert.equal(await podC.get("introspect", "ory_at_SECRET"), null);
      for (const p of [podA, podB, podC]) p.close();
    });

    it("falls back to memory when the store fails, and pauses it after repeated failures", async () => {
      const logs = [];
      const cache = createTokenCache({ mode: "store", storeUrl: valkey.url(), keySecret: secret, storeTimeoutMs: 50, log: (e) => logs.push(e) });
      await valkey.stop();
      for (let i = 0; i < 3; i++) assert.equal(await cache.get("introspect", `t${i}`), null);
      assert.ok(logs.some((l) => l.level === "warn" && /using memory only/.test(l.msg)));
      const before = Date.now();
      assert.equal(await cache.get("introspect", "t9"), null); // paused: answers at once
      assert.ok(Date.now() - before < 40);
      await cache.set("introspect", "m", { active: true });
      assert.deepEqual(await cache.get("introspect", "m"), { active: true }); // memory still works
      cache.close();
    });
  });
});

describe("gateway with the token cache", () => {
  const introspected = [];
  const userinfoCalls = [];
  const revoked = [];
  let hydraPublic, hydraAdmin, publicUrl, adminUrl, valkey;
  const gateways = [];

  before(async () => {
    hydraPublic = http.createServer(async (req, res) => {
      if (req.url === "/userinfo") {
        userinfoCalls.push(req.headers.authorization);
        if (req.headers.authorization !== "Bearer live") return (res.statusCode = 401), res.end('{"error":"invalid_token"}');
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ sub: "user-1", email: "a@b.c", internal: "x" }));
      }
      if (req.url === "/oauth2/revoke") {
        revoked.push(new URLSearchParams(await readText(req)).get("token"));
        return res.end();
      }
      res.end("native");
    });
    hydraAdmin = http.createServer(async (req, res) => {
      const form = new URLSearchParams(await readText(req));
      const token = form.get("token");
      introspected.push(token);
      res.setHeader("content-type", "application/json");
      if (token === "caller") return res.end(JSON.stringify({ active: true, client_id: "api-resource" }));
      if (token === "live" && !revoked.includes("live")) {
        const wanted = (form.get("scope") ?? "").split(" ").filter(Boolean);
        if (wanted.some((s) => !["orders.read", "openid"].includes(s))) return res.end(JSON.stringify({ active: false }));
        return res.end(JSON.stringify({ active: true, sub: "user-1", scope: "openid orders.read", exp: Math.floor(Date.now() / 1000) + 3600 }));
      }
      res.end(JSON.stringify({ active: false }));
    });
    publicUrl = `http://127.0.0.1:${await listen(hydraPublic)}`;
    adminUrl = `http://127.0.0.1:${await listen(hydraAdmin)}`;
    valkey = await fakeValkey();
  });
  after(async () => {
    for (const g of gateways) g.close();
    hydraPublic.close();
    hydraAdmin.close();
    await valkey.stop();
  });
  beforeEach(() => {
    introspected.length = 0;
    userinfoCalls.length = 0;
    revoked.length = 0;
  });

  const start = async (extra) => {
    const server = createGateway({ upstreamUrl: publicUrl, adminUrl, introspectCallerCacheMs: 30_000, log: () => {}, ...extra });
    gateways.push(server);
    return `http://127.0.0.1:${await listen(server)}`;
  };
  const introspect = (base, token, scope) =>
    fetch(`${base}/connect/introspect`, {
      method: "POST",
      headers: { authorization: "Bearer caller", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(scope ? { token, scope } : { token }),
    }).then((r) => r.json());

  it("off: every introspection asks Hydra", async () => {
    const base = await start({ tokenCache: "off" });
    await introspect(base, "live");
    await introspect(base, "live");
    assert.deepEqual(introspected.filter((t) => t === "live"), ["live", "live"]);
  });

  it("memory: an active token is answered from the cache, an inactive one never is", async () => {
    const base = await start({ tokenCache: "memory" });
    assert.equal((await introspect(base, "live")).active, true);
    assert.equal((await introspect(base, "live")).active, true);
    assert.equal((await introspect(base, "nope")).active, false);
    assert.equal((await introspect(base, "nope")).active, false);
    assert.deepEqual(introspected.filter((t) => t !== "caller"), ["live", "nope", "nope"]);
  });

  it("serves a scope request from the cache only when the token has that scope", async () => {
    const base = await start({ tokenCache: "memory" });
    await introspect(base, "live");
    assert.equal((await introspect(base, "live", "orders.read")).active, true); // granted: cached
    assert.equal((await introspect(base, "live", "orders.write")).active, false); // not granted: Hydra decides
    assert.deepEqual(introspected.filter((t) => t !== "caller"), ["live", "live"]);
  });

  it("a revocation through the gateway removes the token from the cache", async () => {
    const base = await start({ tokenCache: "memory" });
    assert.equal((await introspect(base, "live")).active, true);
    const res = await fetch(`${base}/connect/revocation`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "token=live&client_id=app-a",
    });
    assert.equal(res.status, 200);
    assert.deepEqual(revoked, ["live"]); // the body still reached Hydra unchanged
    assert.equal((await introspect(base, "live")).active, false); // asked Hydra again
  });

  it("caches userinfo per token (claims still shaped), never an error", async () => {
    const base = await start({ tokenCache: "memory", userinfoOmitClaims: ["internal"] });
    const get = (token) => fetch(`${base}/connect/userinfo`, { headers: { authorization: `Bearer ${token}` } });
    for (let i = 0; i < 2; i++) {
      const r = await get("live");
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { sub: "user-1", email: "a@b.c" });
    }
    assert.equal((await get("bad")).status, 401);
    assert.equal((await get("bad")).status, 401);
    assert.deepEqual(userinfoCalls, ["Bearer live", "Bearer bad", "Bearer bad"]);
  });

  it("TOKEN_CACHE_USERINFO=false leaves userinfo uncached", async () => {
    const base = await start({ tokenCache: "memory", tokenCacheUserinfo: false });
    for (let i = 0; i < 2; i++) await fetch(`${base}/connect/userinfo`, { headers: { authorization: "Bearer live" } });
    assert.equal(userinfoCalls.length, 2);
  });

  it("store: two gateway instances share one cache", async () => {
    const opts = { tokenCache: "store", cacheStoreUrl: valkey.url(), cacheKeySecret: "s".repeat(32) };
    const podA = await start(opts);
    const podB = await start(opts);
    assert.equal((await introspect(podA, "live")).active, true);
    assert.equal((await introspect(podB, "live")).active, true);
    assert.deepEqual(introspected.filter((t) => t === "live"), ["live"]);
  });

  it("store down: answers still come from Hydra", async () => {
    const dead = await fakeValkey();
    await dead.stop();
    const base = await start({ tokenCache: "store", cacheStoreUrl: dead.url(), cacheKeySecret: "s".repeat(32), cacheStoreTimeoutMs: 50 });
    assert.equal((await introspect(base, "live")).active, true);
    assert.equal((await introspect(base, "nope")).active, false);
  });
});

describe("configuration (environment)", () => {
  it("defaults to the memory cache for 5 seconds, userinfo included", () => {
    const c = configFromEnv({});
    assert.equal(c.tokenCache, "memory");
    assert.equal(c.tokenCacheMs, 5000);
    assert.equal(c.tokenCacheUserinfo, true);
  });

  it("reads off/store and the store settings", () => {
    assert.equal(configFromEnv({ TOKEN_CACHE: "OFF" }).tokenCache, "off");
    const c = configFromEnv({ TOKEN_CACHE: "store", CACHE_STORE_URL: "rediss://h:6380", CACHE_KEY_SECRET: "x", TOKEN_CACHE_SECONDS: "2", TOKEN_CACHE_USERINFO: "false" });
    assert.deepEqual([c.tokenCache, c.cacheStoreUrl, c.cacheKeySecret, c.tokenCacheMs, c.tokenCacheUserinfo], ["store", "rediss://h:6380", "x", 2000, false]);
  });
});
