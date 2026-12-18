import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { configFromEnv, createGateway } from "../server.mjs";
import { createRespClient, encodeCommand, parseReply, parseStoreUrl } from "../src/resp-client.mjs";
import { createTokenCache, LOOKUP_SCRIPT, REVOKED_PREFIX, revocationHash } from "../src/token-cache.mjs";
import { createSingleFlight } from "../src/singleflight.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const readText = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });

/**
 * A stand-in for Redis, used only by these tests: speaks RESP2 for AUTH, SELECT, PING, GET,
 * SET ... PX, DEL and the token cache's lookup script (EVAL, emulated in JavaScript; the real Lua runs
 * against Redis in the load test). Like a paused Redis, `stall()` holds replies (in order) until
 * `resume()`; `stop()` closes every connection and the listener.
 */
async function fakeRedis({ password = "" } = {}) {
  const data = new Map(); // key -> { value, expiresAt }
  const commands = [];
  const sockets = new Set();
  const held = []; // replies waiting for resume(), in order
  const state = { stall: false, connections: 0 };
  const live = (k) => {
    const e = data.get(k);
    return e && e.expiresAt > Date.now() ? e.value : null;
  };
  const encode = (v) => {
    if (v === null) return "$-1\r\n";
    if (typeof v === "number") return `:${v}\r\n`;
    if (v instanceof Error) return `-${v.message}\r\n`;
    if (v === "OK" || v === "PONG") return `+${v}\r\n`;
    return `$${Buffer.byteLength(v)}\r\n${v}\r\n`;
  };
  const reply = (s, v) => {
    if (state.stall) held.push(() => !s.destroyed && s.write(encode(v)));
    else s.write(encode(v));
  };
  const lookup = (key, prefix) => {
    const raw = live(key);
    const m = raw && /^v2:(\d+):([\w-]*):([\w-]*):/.exec(raw);
    if (!m) return null;
    const revokedAt = (k) => Number(live(`${prefix}${k}`) ?? -Infinity);
    if ((m[2] && revokedAt(`s:${m[2]}`) >= Number(m[1])) || (m[3] && revokedAt(`c:${m[3]}`) >= Number(m[1]))) return null;
    return raw;
  };
  const server = net.createServer((s) => {
    sockets.add(s);
    // Like Redis (TCP_NODELAY): with Nagle on, a reply written right after another waits for the
    // client's delayed ACK, 40 ms on Linux, and a 40 ms command timeout then fails on CI runners.
    s.setNoDelay(true);
    state.connections++;
    s.on("close", () => sockets.delete(s));
    s.on("error", () => {}); // a client that hangs up mid-reply (ECONNRESET) is normal here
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
        else if (cmd === "GET") reply(s, live(args[0]));
        else if (cmd === "EVAL") reply(s, lookup(args[2], args[3]));
        else if (cmd === "SET") {
          const px = args[2]?.toUpperCase() === "PX" ? Number(args[3]) : Infinity;
          data.set(args[0], { value: args[1], expiresAt: Date.now() + px });
          reply(s, "OK");
        } else if (cmd === "DEL")
          reply(
            s,
            args.reduce((n, k) => n + (data.delete(k) ? 1 : 0), 0),
          );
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
    get open() {
      return sockets.size;
    },
    stall: () => (state.stall = true),
    resume: () => {
      state.stall = false;
      for (const send of held.splice(0)) send();
    },
    url: (auth = password ? `:${encodeURIComponent(password)}@` : "") => `redis://${auth}127.0.0.1:${port}`,
    stop: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A Redis stand-in in ANOTHER process: it answers while this process's event loop is blocked. */
async function childRedis() {
  const code = `
    const net = require("node:net");
    const srv = net.createServer((s) => s.on("data", (c) => { for (const _ of String(c).matchAll(/\\*1\\r\\n/g)) s.write("+PONG\\r\\n"); }));
    srv.listen(0, "127.0.0.1", () => process.stdout.write(String(srv.address().port) + "\\n"));`;
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((resolve) => child.stdout.once("data", (d) => resolve(Number(String(d).trim()))));
  return { url: `redis://127.0.0.1:${port}`, stop: () => child.kill() };
}

const blockEventLoop = (ms) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* busy: simulates a saturated CPU */
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Waits until `check()` is true (the userinfo cache is filled after the response was sent). */
const waitFor = async (check, ms = 1_000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await sleep(2);
  }
  await sleep(2);
};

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
    assert.deepEqual(parseStoreUrl("rediss://cache-user:p%40ss@redis.example.com:6380/2"), {
      tls: true,
      host: "redis.example.com",
      port: 6380,
      username: "cache-user",
      password: "p@ss",
      db: 2,
    });
    assert.equal(parseStoreUrl("redis://localhost").port, 6379);
    assert.throws(() => parseStoreUrl("http://localhost"), /redis:\/\/ or rediss:\/\//);
  });
});

describe("Redis client", () => {
  let redis;
  before(async () => (redis = await fakeRedis({ password: "s3cret-pass" })));
  after(() => redis.stop());

  it("authenticates, selects the database and runs pipelined commands", async () => {
    const client = createRespClient({ url: `${redis.url()}/3` });
    const [set, got, missing] = await Promise.all([
      client.command("SET", "k1", "v1", "PX", 5000),
      client.command("GET", "k1"),
      client.command("GET", "nope"),
    ]);
    assert.deepEqual([set, got, missing], ["OK", "v1", null]);
    assert.deepEqual(redis.commands.slice(0, 2), [
      ["AUTH", "s3cret-pass"],
      ["SELECT", "3"],
    ]);
    assert.equal(await client.command("DEL", "k1", "k2"), 1);
    client.close();
  });

  it("rejects a wrong password and does not keep the connection", async () => {
    const client = createRespClient({ url: redis.url(":wrong@") });
    await assert.rejects(client.command("GET", "k"), /WRONGPASS/);
    await assert.rejects(client.command("GET", "k"), /WRONGPASS/); // authenticates again, never skips AUTH
    client.close();
  });

  it("a slow reply times out its own command only: the connection and the next commands carry on", async () => {
    const client = createRespClient({ url: redis.url(), timeoutMs: 40, hardTimeoutMs: 2_000 });
    await client.command("SET", "a", "value-a");
    await client.command("SET", "b", "value-b");
    const connections = redis.state.connections;
    redis.stall();
    const late = client.command("GET", "a");
    await assert.rejects(late, (err) => err.timeout === true && /timed out/.test(err.message));
    const next = client.command("GET", "b"); // queued behind the abandoned one
    redis.resume();
    assert.equal(await next, "value-b"); // the late reply of GET a was discarded, not given to GET b
    assert.equal(redis.state.connections, connections, "no reconnect");
    client.close();
  });

  it("drops the connection when a reply is still missing after the hard timeout, then reconnects", async () => {
    const client = createRespClient({ url: redis.url(), timeoutMs: 20, hardTimeoutMs: 100 });
    await client.command("PING");
    const connections = redis.state.connections;
    redis.stall();
    await assert.rejects(client.command("GET", "k"), /timed out/);
    await sleep(150);
    redis.resume();
    assert.equal(await client.command("PING"), "PONG");
    assert.equal(redis.state.connections, connections + 1);
    client.close();
  });

  it("never waits longer than its own timeout for a connection being opened (Redis paused during AUTH)", async () => {
    const client = createRespClient({ url: redis.url(), timeoutMs: 40, connectTimeoutMs: 1_000 });
    redis.stall();
    const started = Date.now();
    await assert.rejects(client.command("GET", "k"), (err) => err.timeout === true && /connecting/.test(err.message));
    assert.ok(Date.now() - started < 400, `waited ${Date.now() - started} ms`);
    redis.resume();
    client.close();
  });

  it("marks a connection that cannot be opened (connectFailed)", async () => {
    const gone = await fakeRedis();
    await gone.stop();
    const client = createRespClient({ url: gone.url(), timeoutMs: 1_000 });
    await assert.rejects(client.command("GET", "k"), (err) => err.connectFailed === true);
    client.close();
  });

  it("fails every pending command of a dropped connection with the same error object", async () => {
    const client = createRespClient({ url: redis.url(), timeoutMs: 1_000 });
    await client.command("PING");
    redis.stall();
    const all = [client.command("GET", "x"), client.command("GET", "y"), client.command("GET", "z")];
    await sleep(10); // all three written and waiting for their replies
    client.close();
    const errors = await Promise.all(all.map((p) => p.catch((e) => e)));
    assert.ok(errors[0] instanceof Error);
    assert.ok(errors.every((e) => e === errors[0]));
    redis.resume();
  });
});

describe("Redis client and a busy event loop", () => {
  let other;
  before(async () => (other = await childRedis()));
  after(() => other.stop());

  it("a reply that arrived while this process was blocked is not a timeout", async () => {
    const client = createRespClient({ url: other.url, timeoutMs: 30 });
    await client.command("PING"); // connected
    const pending = client.command("PING");
    blockEventLoop(150); // the reply arrives meanwhile; the 30 ms timer is overdue when the loop resumes
    assert.equal(await pending, "PONG");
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
    let redis;
    beforeEach(async () => (redis = await fakeRedis({ password: "pw-123456" })));
    afterEach(() => redis.stop());
    const secret = "k".repeat(32);

    it("shares entries between gateway processes without ever storing the token", async () => {
      const podA = createTokenCache({ mode: "store", storeUrl: redis.url(), keySecret: secret });
      const podB = createTokenCache({ mode: "store", storeUrl: redis.url(), keySecret: secret });
      await podA.set("introspect", "ory_at_SECRET", { active: true, sub: "u1" });
      assert.deepEqual(await podB.get("introspect", "ory_at_SECRET"), { active: true, sub: "u1" });
      const dump = JSON.stringify([...redis.data.entries()]);
      assert.ok(!dump.includes("ory_at_SECRET"), "the store must not hold the token");
      assert.match([...redis.data.keys()][0], /^thermis:tc:v1:introspect:[A-Za-z0-9_-]{43}$/);
      // A revocation in one instance removes the entry from the store, so no other instance gets it from
      // there (an instance that read it itself keeps it in its 1-second memory layer at most).
      await podB.delete("ory_at_SECRET");
      assert.equal(redis.data.size, 0);
      const podC = createTokenCache({ mode: "store", storeUrl: redis.url(), keySecret: secret });
      assert.equal(await podC.get("introspect", "ory_at_SECRET"), null);
      for (const p of [podA, podB, podC]) p.close();
    });

    it("falls back to memory when the store fails, and pauses it once most calls fail", async () => {
      const logs = [];
      const cache = createTokenCache({
        mode: "store",
        storeUrl: redis.url(),
        keySecret: secret,
        storeTimeoutMs: 50,
        breakerMinCalls: 3,
        log: (e) => logs.push(e),
      });
      await redis.stop();
      for (let i = 0; i < 3; i++) assert.equal(await cache.get("introspect", `t${i}`), null);
      assert.ok(logs.some((l) => l.level === "warn" && /using memory only/.test(l.msg)));
      assert.equal(cache.breakerState(), "open");
      const before = Date.now();
      assert.equal(await cache.get("introspect", "t9"), null); // paused: answers at once
      assert.ok(Date.now() - before < 40);
      await cache.set("introspect", "m", { active: true }, undefined, { subject: "u1" });
      assert.deepEqual(await cache.get("introspect", "m"), { active: true }); // memory still works
      cache.close();
    });

    it("looks entries up with the revocation script, and a marker newer than the entry hides it", async () => {
      const cache = createTokenCache({ mode: "store", storeUrl: redis.url(), keySecret: secret });
      const fetchedAt = Date.now() - 1_000;
      await cache.set("introspect", "tok-1", { active: true, sub: "user-1" }, undefined, {
        subject: "user-1",
        clientId: "app-a",
        fetchedAt,
      });
      await cache.set("introspect", "tok-2", { active: true, sub: "user-2" }, undefined, {
        subject: "user-2",
        clientId: "app-b",
        fetchedAt,
      });
      const other = createTokenCache({ mode: "store", storeUrl: redis.url(), keySecret: secret }); // no memory copy
      assert.deepEqual(await other.get("introspect", "tok-1"), { active: true, sub: "user-1" });
      assert.ok(
        redis.commands.some(
          ([c, script, n, , prefix]) => c === "EVAL" && script === LOOKUP_SCRIPT && n === "1" && prefix === REVOKED_PREFIX,
        ),
      );
      // A marker older than the entry changes nothing; one at or after its fetch time hides it.
      redis.data.set(`${REVOKED_PREFIX}s:${revocationHash(secret, "s", "user-1")}`, { value: String(fetchedAt - 1), expiresAt: Infinity });
      const third = createTokenCache({ mode: "store", storeUrl: redis.url(), keySecret: secret });
      assert.deepEqual(await third.get("introspect", "tok-1"), { active: true, sub: "user-1" });
      redis.data.set(`${REVOKED_PREFIX}s:${revocationHash(secret, "s", "user-1")}`, { value: String(fetchedAt + 5), expiresAt: Infinity });
      redis.data.set(`${REVOKED_PREFIX}c:${revocationHash(secret, "c", "app-b")}`, { value: String(fetchedAt), expiresAt: Infinity });
      const fourth = createTokenCache({ mode: "store", storeUrl: redis.url(), keySecret: secret });
      assert.equal(await fourth.get("introspect", "tok-1"), null); // subject revoked
      assert.equal(await fourth.get("introspect", "tok-2"), null); // client revoked
      for (const c of [cache, other, third, fourth]) c.close();
    });
  });

  it("computes revocation hashes exactly like the management API (shared test vector)", () => {
    assert.equal(revocationHash("k".repeat(32), "s", "user-1"), "TpwFuZKHKyacsmFz3IgNmVPimyvdgCOrurZsRRC_AfI");
    assert.equal(revocationHash("k".repeat(32), "c", "app-a"), "EHt4uSeO4XC1zqIeLaq3ViHJO84eK3qqvIE9qOcoXWc");
  });

  describe("store entries and the circuit breaker (fake clock, scripted store)", () => {
    const secret = "k".repeat(32);
    /** A store whose answers the test decides; records every command. */
    const scripted = () => {
      const sent = [];
      const store = {
        answer: async () => null,
        command: (...args) => {
          sent.push(args);
          return args[0] === "PING" ? store.ping() : store.answer(...args);
        },
        ping: async () => "PONG",
        close() {},
      };
      return { store, sent };
    };

    it("keeps store entries for CACHE_STORE_TTL_SECONDS, never past exp; without subject or client only TOKEN_CACHE_SECONDS", async () => {
      let t = 1_000_000;
      const { store, sent } = scripted();
      const cache = createTokenCache({ mode: "store", store, keySecret: secret, ttlMs: 5_000, storeTtlMs: 300_000, now: () => t });
      await cache.set("introspect", "a", { active: true }, undefined, { subject: "u1", clientId: "c1", fetchedAt: t - 7 });
      await cache.set("introspect", "b", { active: true }, (t + 60_000) / 1000, { subject: "u1" });
      await cache.set("userinfo", "c", { sub: "u1" });
      const px = sent.filter((c) => c[0] === "SET").map((c) => c[4]);
      assert.deepEqual(px, [300_000, 60_000, 5_000]);
      assert.match(sent[0][2], /^v2:999993:[\w-]{43}:[\w-]{43}:\{"v":\{"active":true\},"until":1300000\}$/);
      // The memory layer in front of a healthy store holds an entry for 1 second.
      assert.deepEqual(await cache.get("introspect", "a"), { active: true });
      t += 1_001;
      assert.equal(await cache.get("introspect", "a"), null);
      cache.close();
    });

    it("opens only when most calls in the window fail, and counts a dropped connection once", async () => {
      let t = 1_000_000;
      const logs = [];
      const { store, sent } = scripted();
      const cache = createTokenCache({
        mode: "store",
        store,
        keySecret: secret,
        breakerMinCalls: 6,
        breakerFailureRatio: 0.5,
        breakerWindowMs: 10_000,
        now: () => t,
        log: (e) => logs.push(e),
      });
      const drop = new Error("cache store connection closed");
      store.answer = async () => {
        throw drop;
      };
      for (let i = 0; i < 8; i++) await cache.get("introspect", `d${i}`); // one drop failing 8 calls = 1 failure
      assert.equal(cache.breakerState(), "closed");
      store.answer = async () => null;
      for (let i = 0; i < 3; i++) await cache.get("introspect", `ok${i}`);
      store.answer = async () => {
        throw Object.assign(new Error("cache store timed out after 100 ms"), { timeout: true });
      };
      await cache.get("introspect", "f1"); // 2 failures / 5 calls
      assert.equal(cache.breakerState(), "closed");
      await cache.get("introspect", "f2"); // 3 / 6 = 50 % of 6 calls: open
      assert.equal(cache.breakerState(), "open");
      assert.ok(logs.some((l) => l.level === "warn" && /using memory only/.test(l.msg) && l.retryInSeconds === 5));
      const before = sent.length;
      await cache.get("introspect", "while-open");
      assert.equal(sent.length, before, "the store is not called while open");
      // After the pause one PING decides; requests do not wait for it.
      t += 5_000;
      assert.equal(await cache.get("introspect", "probe"), null);
      assert.deepEqual(sent.at(-1), ["PING"]);
      await sleep(0);
      assert.equal(cache.breakerState(), "closed");
      assert.ok(logs.some((l) => l.level === "info" && /reachable again/.test(l.msg)));
      cache.close();
    });

    it("opens at once when the store cannot be reached, and judges the LAST calls, not the whole window", async () => {
      let t = 1_000_000;
      const { store } = scripted();
      const cache = createTokenCache({ mode: "store", store, keySecret: secret, breakerMinCalls: 6, now: () => t });
      store.answer = async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND redis"), { connectFailed: true });
      };
      await cache.get("introspect", "x");
      assert.equal(cache.breakerState(), "open", "unreachable store: no ratio needed");
      cache.close();

      const healthy = scripted();
      const busy = createTokenCache({ mode: "store", store: healthy.store, keySecret: secret, breakerMinCalls: 6, now: () => t });
      for (let i = 0; i < 500; i++) await busy.get("introspect", `ok${i}`); // many successes first
      healthy.store.answer = async () => {
        throw Object.assign(new Error("cache store timed out after 100 ms"), { timeout: true });
      };
      for (let i = 0; i < 3; i++) await busy.get("introspect", `slow${i}`);
      assert.equal(busy.breakerState(), "open", "3 of the last 6 calls failed: open, despite 500 earlier successes");
      busy.close();
    });

    it("pauses longer after each failed probe (5 s, 10 s, 30 s)", async () => {
      let t = 0;
      const logs = [];
      const { store } = scripted();
      store.answer = async () => {
        throw new Error("ECONNREFUSED");
      };
      store.ping = async () => {
        throw new Error("ECONNREFUSED");
      };
      const cache = createTokenCache({
        mode: "store",
        store,
        keySecret: secret,
        breakerMinCalls: 1,
        now: () => t,
        log: (e) => logs.push(e),
      });
      await cache.get("introspect", "x"); // opens for 5 s
      for (const wait of [5_000, 10_000, 30_000]) {
        t += wait - 1;
        await cache.get("introspect", "x");
        assert.equal(cache.breakerState(), "open", "still paused");
        t += 1;
        await cache.get("introspect", "x"); // probe
        await sleep(0);
        assert.equal(cache.breakerState(), "open", "probe failed");
      }
      assert.equal(logs.filter((l) => l.level === "warn").length, 1, "one warning per outage");
      cache.close();
    });

    it("while the store is skipped, memory keeps entries for TOKEN_CACHE_SECONDS instead of 1 second", async () => {
      let t = 0;
      const { store } = scripted();
      store.answer = async () => {
        throw new Error("ECONNREFUSED");
      };
      store.ping = () => new Promise(() => {}); // probe never answers: stays "probing"
      // random 0: no jitter, the fallback age is the whole TOKEN_CACHE_SECONDS.
      const cache = createTokenCache({
        mode: "store",
        store,
        keySecret: secret,
        ttlMs: 5_000,
        breakerMinCalls: 1,
        now: () => t,
        random: () => 0,
      });
      await cache.get("introspect", "x"); // open
      await cache.set("introspect", "m", { active: true }, undefined, { subject: "u1" });
      t += 4_000;
      assert.deepEqual(await cache.get("introspect", "m"), { active: true });
      t += 1_001;
      assert.equal(await cache.get("introspect", "m"), null);
      cache.close();
    });

    // Fallback: an answer confirmed by the store (or Hydra) in the last TOKEN_CACHE_SECONDS stays in memory
    // and is served when the store cannot answer, so an outage does not send every active token to Hydra
    // at once. Its age limit is jittered (half to all of TOKEN_CACHE_SECONDS), so the entries do not all
    // expire in the same second either.
    const timeout = () => Object.assign(new Error("cache store timed out after 100 ms"), { timeout: true });
    const confirmed = async (cache, store, t) => {
      store.answer = async () => `v2:${t}:s:c:${JSON.stringify({ v: { active: true }, until: t + 300_000 })}`;
      return cache.get("introspect", "tok"); // confirmed by the store now, kept in memory
    };

    it("fallback: a failing store call is answered from memory while the last confirmation is recent enough", async () => {
      let t = 1_000_000;
      const results = [];
      const { store } = scripted();
      const cache = createTokenCache({
        mode: "store",
        store,
        keySecret: secret,
        ttlMs: 5_000,
        breakerMinCalls: 100, // the breaker stays closed: this is the store failing before it opens
        now: () => t,
        random: () => 0.5, // fallback age 5 s x (1 - 0.5 x 0.5) = 3.75 s
        onLookup: (kind, result) => results.push(result),
      });
      assert.deepEqual(await confirmed(cache, store, t), { active: true });
      store.answer = async () => {
        throw timeout();
      };
      t += 3_749;
      assert.deepEqual(await cache.get("introspect", "tok"), { active: true });
      t += 2;
      assert.equal(await cache.get("introspect", "tok"), null);
      assert.deepEqual(results, ["hit", "fallback", "miss"]);
      cache.close();
    });

    it("fallback: while the breaker is open, answers confirmed before the outage are served without the store", async () => {
      let t = 1_000_000;
      const { store, sent } = scripted();
      const cache = createTokenCache({ mode: "store", store, keySecret: secret, ttlMs: 5_000, now: () => t, random: () => 0 });
      await confirmed(cache, store, t);
      store.answer = async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { connectFailed: true });
      };
      t += 1_500;
      assert.deepEqual(await cache.get("introspect", "tok"), { active: true }, "store failed, breaker opens, fallback served");
      assert.equal(cache.breakerState(), "open");
      const before = sent.length;
      t += 3_000;
      assert.deepEqual(await cache.get("introspect", "tok"), { active: true });
      assert.equal(sent.length, before, "the store is not called while open");
      t += 501; // 5.001 s after the confirmation: never past TOKEN_CACHE_SECONDS
      assert.equal(await cache.get("introspect", "tok"), null);
      cache.close();
    });

    it("fallback: a store answer of 'not there' (expired, revoked) drops the memory copy for good", async () => {
      let t = 1_000_000;
      const { store } = scripted();
      const cache = createTokenCache({
        mode: "store",
        store,
        keySecret: secret,
        ttlMs: 5_000,
        breakerMinCalls: 100,
        now: () => t,
        random: () => 0,
      });
      await confirmed(cache, store, t);
      t += 1_001;
      store.answer = async () => null; // e.g. a revocation marker newer than the entry
      assert.equal(await cache.get("introspect", "tok"), null);
      store.answer = async () => {
        throw timeout();
      };
      t += 100;
      assert.equal(await cache.get("introspect", "tok"), null, "a revoked answer is never a fallback");
      cache.close();
    });

    it("fallback: a revocation through the gateway removes it too", async () => {
      let t = 1_000_000;
      const { store } = scripted();
      const cache = createTokenCache({
        mode: "store",
        store,
        keySecret: secret,
        ttlMs: 5_000,
        breakerMinCalls: 100,
        now: () => t,
        random: () => 0,
      });
      await confirmed(cache, store, t);
      store.answer = async () => 1; // DEL
      await cache.delete("tok");
      store.answer = async () => {
        throw timeout();
      };
      t += 1_500;
      assert.equal(await cache.get("introspect", "tok"), null);
      cache.close();
    });

    it("fallback: counted from when Hydra's answer arrived, so a slow Hydra does not shorten it", async () => {
      // fetchedAt (taken before asking Hydra) stays the store entry's time for the revocation markers.
      // Counting the memory age from it made every slow answer arrive half expired: more misses, a
      // slower Hydra, still shorter fallbacks (chaos load test, December 2026).
      let t = 1_000_000;
      const { store, sent } = scripted();
      const cache = createTokenCache({
        mode: "store",
        store,
        keySecret: secret,
        ttlMs: 5_000,
        breakerMinCalls: 100,
        now: () => t,
        random: () => 0,
      });
      await cache.set("introspect", "slow", { active: true }, undefined, { subject: "u1", fetchedAt: t - 3_000 });
      assert.match(sent.at(-1)[2], /^v2:997000:/, "the store entry keeps the time Hydra was asked");
      store.answer = async () => {
        throw timeout();
      };
      t += 4_999;
      assert.deepEqual(await cache.get("introspect", "slow"), { active: true });
      t += 2;
      assert.equal(await cache.get("introspect", "slow"), null);
      cache.close();
    });

    it("fallback: the age limit is jittered between half and all of TOKEN_CACHE_SECONDS", async () => {
      for (const [random, servedAt, goneAt] of [
        [() => 0, 4_999, 5_001], // the most: the whole 5 s
        [() => 0.999_999, 2_499, 2_501], // the least: half of it
      ]) {
        let t = 1_000_000;
        const { store } = scripted();
        const cache = createTokenCache({
          mode: "store",
          store,
          keySecret: secret,
          ttlMs: 5_000,
          breakerMinCalls: 100,
          now: () => t,
          random,
        });
        await confirmed(cache, store, t);
        store.answer = async () => {
          throw timeout();
        };
        t += servedAt;
        assert.deepEqual(await cache.get("introspect", "tok"), { active: true }, `served at ${servedAt} ms`);
        t += goneAt - servedAt;
        assert.equal(await cache.get("introspect", "tok"), null, `gone at ${goneAt} ms`);
        cache.close();
      }
    });

    it("concurrent lookups of one token share one store call", async () => {
      const { store, sent } = scripted();
      let release;
      store.answer = () => new Promise((r) => (release = () => r(null)));
      const coalesced = [];
      const cache = createTokenCache({ mode: "store", store, keySecret: secret, onCoalesced: () => coalesced.push(1) });
      const all = Array.from({ length: 5 }, () => cache.get("introspect", "same"));
      await sleep(0);
      release();
      await Promise.all(all);
      assert.equal(sent.filter((c) => c[0] === "EVAL").length, 1);
      assert.equal(coalesced.length, 4);
      cache.close();
    });
  });
});

describe("single flight", () => {
  it("shares one call per key while it runs, then forgets it", async () => {
    let calls = 0;
    const flights = createSingleFlight();
    const fn = async () => {
      calls++;
      await sleep(5);
      return calls;
    };
    const [a, b, c] = await Promise.all([flights.run("k", fn), flights.run("k", fn), flights.run("other", fn)]);
    assert.deepEqual([a, b, calls], [a, a, 2]);
    assert.ok(c >= 1);
    assert.equal(flights.size, 0);
    await flights.run("k", fn);
    assert.equal(calls, 3);
  });

  it("passes a failure to every waiter and does not keep it", async () => {
    const flights = createSingleFlight();
    const boom = () => Promise.reject(new Error("boom"));
    const results = await Promise.allSettled([flights.run("k", boom), flights.run("k", boom)]);
    assert.ok(results.every((r) => r.status === "rejected" && r.reason.message === "boom"));
    assert.equal(await flights.run("k", async () => "ok"), "ok");
  });
});

describe("gateway with the token cache", () => {
  const introspected = [];
  const userinfoCalls = [];
  const revoked = [];
  let hydraPublic, hydraAdmin, publicUrl, adminUrl, redis;
  const gateways = [];

  before(async () => {
    hydraPublic = http.createServer(async (req, res) => {
      if (req.url === "/userinfo") {
        userinfoCalls.push(req.headers.authorization);
        if (!["Bearer live", "Bearer short"].includes(req.headers.authorization))
          return ((res.statusCode = 401), res.end('{"error":"invalid_token"}'));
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
      // exp is in whole seconds: rounding up keeps 1-2 s of lifetime, whatever the time within the current second
      // (rounding down left 0-1 s, and the cache rightly refused a token about to expire).
      if (token === "short")
        return res.end(JSON.stringify({ active: true, sub: "user-1", client_id: "app-a", exp: Math.ceil(Date.now() / 1000) + 1 }));
      if (token === "live" && !revoked.includes("live")) {
        const wanted = (form.get("scope") ?? "").split(" ").filter(Boolean);
        if (wanted.some((s) => !["orders.read", "openid"].includes(s))) return res.end(JSON.stringify({ active: false }));
        return res.end(
          JSON.stringify({ active: true, sub: "user-1", scope: "openid orders.read", exp: Math.floor(Date.now() / 1000) + 3600 }),
        );
      }
      res.end(JSON.stringify({ active: false }));
    });
    publicUrl = `http://127.0.0.1:${await listen(hydraPublic)}`;
    adminUrl = `http://127.0.0.1:${await listen(hydraAdmin)}`;
    redis = await fakeRedis();
  });
  after(async () => {
    for (const g of gateways) g.close();
    hydraPublic.close();
    hydraAdmin.close();
    await redis.stop();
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
    assert.deepEqual(
      introspected.filter((t) => t === "live"),
      ["live", "live"],
    );
  });

  it("memory: an active token is answered from the cache, an inactive one never is", async () => {
    const base = await start({ tokenCache: "memory" });
    assert.equal((await introspect(base, "live")).active, true);
    assert.equal((await introspect(base, "live")).active, true);
    assert.equal((await introspect(base, "nope")).active, false);
    assert.equal((await introspect(base, "nope")).active, false);
    assert.deepEqual(
      introspected.filter((t) => t !== "caller"),
      ["live", "nope", "nope"],
    );
  });

  it("serves a scope request from the cache only when the token has that scope", async () => {
    const base = await start({ tokenCache: "memory" });
    await introspect(base, "live");
    assert.equal((await introspect(base, "live", "orders.read")).active, true); // granted: cached
    assert.equal((await introspect(base, "live", "orders.write")).active, false); // not granted: Hydra decides
    assert.deepEqual(
      introspected.filter((t) => t !== "caller"),
      ["live", "live"],
    );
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
      await waitFor(() => introspected.includes("live")); // cached once the token's exp is known
    }
    assert.equal((await get("bad")).status, 401);
    assert.equal((await get("bad")).status, 401);
    assert.deepEqual(userinfoCalls, ["Bearer live", "Bearer bad", "Bearer bad"]);
  });

  it("never serves cached userinfo past the token's exp", async () => {
    const base = await start({ tokenCache: "memory", tokenCacheMs: 5_000 });
    const get = () => fetch(`${base}/connect/userinfo`, { headers: { authorization: "Bearer short" } });
    assert.equal((await get()).status, 200);
    await waitFor(() => introspected.includes("short"));
    assert.equal((await get()).status, 200);
    assert.equal(userinfoCalls.length, 1, "second answer from the cache");
    await sleep(2_100); // exp (1-2 s away) passed, TTL (5 s) not
    assert.equal((await get()).status, 200);
    assert.equal(userinfoCalls.length, 2, "asked Hydra again after exp");
  });

  it("concurrent introspections of one token reach Hydra once", async () => {
    const base = await start({ tokenCache: "memory" });
    const results = await Promise.all(Array.from({ length: 10 }, () => introspect(base, "live")));
    assert.ok(results.every((r) => r.active === true));
    assert.equal(introspected.filter((t) => t === "live").length, 1);
  });

  it("TOKEN_CACHE_USERINFO=false leaves userinfo uncached", async () => {
    const base = await start({ tokenCache: "memory", tokenCacheUserinfo: false });
    for (let i = 0; i < 2; i++) await fetch(`${base}/connect/userinfo`, { headers: { authorization: "Bearer live" } });
    assert.equal(userinfoCalls.length, 2);
  });

  it("store: two gateway instances share one cache", async () => {
    const opts = { tokenCache: "store", cacheStoreUrl: redis.url(), cacheKeySecret: "s".repeat(32) };
    const podA = await start(opts);
    const podB = await start(opts);
    assert.equal((await introspect(podA, "live")).active, true);
    assert.equal((await introspect(podB, "live")).active, true);
    assert.deepEqual(
      introspected.filter((t) => t === "live"),
      ["live"],
    );
  });

  it("store down: answers still come from Hydra", async () => {
    const dead = await fakeRedis();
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

  it("store settings: TTL 300 s, timeout 100 ms, breaker 50 % of 20 calls in 10 s", () => {
    const c = configFromEnv({});
    assert.deepEqual(
      [c.cacheStoreTtlMs, c.cacheStoreTimeoutMs, c.cacheBreakerWindowMs, c.cacheBreakerMinCalls, c.cacheBreakerFailureRatio],
      [300_000, 100, 10_000, 20, 0.5],
    );
    const set = configFromEnv({
      CACHE_STORE_TTL_SECONDS: "120",
      CACHE_STORE_TIMEOUT_MS: "250",
      CACHE_BREAKER_WINDOW_SECONDS: "30",
      CACHE_BREAKER_MIN_CALLS: "50",
      CACHE_BREAKER_FAILURE_RATIO: "0.8",
    });
    assert.deepEqual(
      [set.cacheStoreTtlMs, set.cacheStoreTimeoutMs, set.cacheBreakerWindowMs, set.cacheBreakerMinCalls, set.cacheBreakerFailureRatio],
      [120_000, 250, 30_000, 50, 0.8],
    );
  });

  it("empty, invalid or out-of-range numbers fall back to the default (docker-compose passes unset as empty)", () => {
    const c = configFromEnv({
      CACHE_STORE_TIMEOUT_MS: "",
      CACHE_STORE_TTL_SECONDS: "abc",
      TOKEN_CACHE_SECONDS: "",
      UPSTREAM_QUEUE_TIMEOUT_MS: " ",
    });
    assert.deepEqual([c.cacheStoreTimeoutMs, c.cacheStoreTtlMs, c.tokenCacheMs, c.upstreamQueueTimeoutMs], [100, 300_000, 5_000, 5_000]);
    assert.equal(configFromEnv({ CACHE_STORE_TIMEOUT_MS: "0" }).cacheStoreTimeoutMs, 100, "0 would fail every lookup");
    assert.equal(
      configFromEnv({ CACHE_STORE_TTL_SECONDS: "86400" }).cacheStoreTtlMs,
      300_000,
      "above 1 hour: revocation markers live 24 h",
    );
    assert.equal(configFromEnv({ TOKEN_CACHE_SECONDS: "0" }).tokenCacheMs, 0, "0 still turns the cache off");
  });

  it("uses the Redis store by default once CACHE_STORE_URL is set (docker-compose passes unset as empty)", () => {
    const url = "redis://:pw@redis:6379/0";
    assert.equal(configFromEnv({ CACHE_STORE_URL: url }).tokenCache, "store");
    assert.equal(configFromEnv({ TOKEN_CACHE: "", CACHE_STORE_URL: url }).tokenCache, "store");
    assert.equal(configFromEnv({ TOKEN_CACHE: "memory", CACHE_STORE_URL: url }).tokenCache, "memory", "an explicit mode wins");
    assert.equal(configFromEnv({ CACHE_STORE_URL: "" }).tokenCache, "memory");
  });

  it("reads off/store and the store settings", () => {
    assert.equal(configFromEnv({ TOKEN_CACHE: "OFF" }).tokenCache, "off");
    const c = configFromEnv({
      TOKEN_CACHE: "store",
      CACHE_STORE_URL: "rediss://h:6380",
      CACHE_KEY_SECRET: "x",
      TOKEN_CACHE_SECONDS: "2",
      TOKEN_CACHE_USERINFO: "false",
    });
    assert.deepEqual(
      [c.tokenCache, c.cacheStoreUrl, c.cacheKeySecret, c.tokenCacheMs, c.tokenCacheUserinfo],
      ["store", "rediss://h:6380", "x", 2000, false],
    );
  });
});
