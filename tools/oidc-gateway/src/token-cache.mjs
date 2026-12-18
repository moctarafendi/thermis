// Short-lived cache of token lookups: introspection results and userinfo documents.
//
//   TOKEN_CACHE=off      every lookup goes to Hydra (revocation takes effect at once)
//   TOKEN_CACHE=memory   (default) per gateway process for TOKEN_CACHE_SECONDS; a token revoked
//                        outside the gateway can stay "active" that long in the processes that cached it
//   TOKEN_CACHE=store    shared by every gateway instance through Redis for
//                        CACHE_STORE_TTL_SECONDS (default 300), with a 1-second memory layer in front.
//                        Revocations made by the management API reach it within that second (below).
//
// Rules: only positive answers are cached (an active token, a 200 userinfo), never past the token's
// exp; keys are an HMAC of the token, so neither memory nor the store ever holds a token; a revocation
// through the gateway deletes the token's entries everywhere. The store is optional at run time:
// when it fails, lookups fall back to memory and Hydra, never to an error.
//
// Revocation markers (store mode). Every store entry records when its answer was fetched from Hydra
// and an HMAC of the token's subject and client. When the management API revokes a subject's sessions
// or a client's tokens it writes `thermis:tc:v1:rv:s:<hmac>` / `...rv:c:<hmac>` = revocation time
// (packages/server-kit/src/token-cache-revocations.ts). A lookup runs one Lua script that returns the
// entry only when it was fetched after both markers: one round trip, no JSON parsing in Redis.
//
// Circuit breaker (store mode). The store is skipped (memory only, TOKEN_CACHE_SECONDS) when at least
// CACHE_BREAKER_FAILURE_RATIO of the last CACHE_BREAKER_MIN_CALLS calls (all within
// CACHE_BREAKER_WINDOW_SECONDS) failed, or at once when a connection cannot be opened at all. One
// dropped connection counts once, however many commands it failed. After a pause (5 s, then 10 s,
// then 30 s) a single PING decides whether the store is used again.
//
// Fallback (store mode). Memory keeps each answer up to TOKEN_CACHE_SECONDS after the store (or Hydra)
// last confirmed it, but serves it on its own only for the first second. When the store cannot answer
// (a failed call, or the breaker skipping it), an answer confirmed within its jittered fallback age
// (half to all of TOKEN_CACHE_SECONDS) is served instead of asking Hydra. Without it, an outage sent
// every active token to Hydra within one second, and the replacements expired together again 5 s
// later (load test, December 2026: 2 vCPU saturated, p95 up to seconds). A store answer of "gone" or
// "revoked" removes the memory copy, so it never becomes a fallback.
import { createHmac, randomBytes } from "node:crypto";
import { createRespClient } from "./resp-client.mjs";
import { createSingleFlight } from "./singleflight.mjs";

export const TOKEN_CACHE_MODES = Object.freeze(["off", "memory", "store"]);
export const CACHE_KINDS = Object.freeze(["introspect", "userinfo"]);
export const KEY_PREFIX = "thermis:tc:v1:";
/** Revocation markers written by the management API; keep in step with token-cache-revocations.ts. */
export const REVOKED_PREFIX = `${KEY_PREFIX}rv:`;
const MEMORY_LAYER_MS_WITH_STORE = 1_000;
/** A fallback's age limit is TOKEN_CACHE_SECONDS x (1 - FALLBACK_JITTER x random): half to all of it. */
const FALLBACK_JITTER = 0.5;
const BREAKER_PAUSES_MS = [5_000, 10_000, 30_000];
const BREAKER_STATES = Object.freeze({ closed: "closed", open: "open", probing: "probing" });

/** HMAC of a subject ("s") or client id ("c"), the same as the management API computes for its markers. */
export const revocationHash = (secret, kind, id) => createHmac("sha256", secret).update(`${kind}:${id}`).digest("base64url");

// Store entry: "v2:<fetched at, ms>:<subject hmac>:<client hmac>:<JSON {v, until}>". The script returns it
// only when no marker for its subject or client is at or after the time it was fetched.
const ENTRY = /^v2:(\d+):([A-Za-z0-9_-]*):([A-Za-z0-9_-]*):/;
export const LOOKUP_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return false end
local t, s, c = string.match(raw, '^v2:(%d+):([%w_-]*):([%w_-]*):')
if not t then return false end
t = tonumber(t)
if s ~= '' then
  local r = redis.call('GET', ARGV[1] .. 's:' .. s)
  if r and tonumber(r) >= t then return false end
end
if c ~= '' then
  local r = redis.call('GET', ARGV[1] .. 'c:' .. c)
  if r and tonumber(r) >= t then return false end
end
return raw`;

export function createTokenCache({
  mode = "off",
  ttlMs = 5_000,
  storeTtlMs = 300_000,
  maxEntries = 50_000,
  keySecret = "",
  storeUrl = "",
  storeTimeoutMs = 100,
  breakerWindowMs = 10_000,
  breakerMinCalls = 20,
  breakerFailureRatio = 0.5,
  store = null,
  log = () => {},
  now = Date.now,
  random = Math.random, // fallback jitter (tests pass a fixed value)
  onLookup = () => {}, // (kind, "hit" | "fallback" | "miss") for metrics
  onStoreCall = () => {}, // (operation, "ok" | "error" | "timeout", seconds) for metrics
  onCoalesced = () => {},
} = {}) {
  if (!TOKEN_CACHE_MODES.includes(mode)) throw new Error(`TOKEN_CACHE must be one of ${TOKEN_CACHE_MODES.join(", ")}`);
  if (mode === "off" || ttlMs <= 0) {
    const none = async () => null;
    return { mode: "off", enabled: false, get: none, set: none, delete: none, breakerState: () => BREAKER_STATES.closed, close() {} };
  }
  if (mode === "store") {
    if (!storeUrl && !store) throw new Error("TOKEN_CACHE=store needs CACHE_STORE_URL");
    // Every instance (and the management API) must derive the same key from the same token or subject.
    if (String(keySecret).length < 16) throw new Error("TOKEN_CACHE=store needs CACHE_KEY_SECRET (at least 16 characters)");
  }
  const secret = keySecret || randomBytes(32).toString("base64url");
  const client = mode === "store" ? (store ?? createRespClient({ url: storeUrl, timeoutMs: storeTimeoutMs })) : null;
  // key -> { value, until, confirmedAt, fallbackMs }. `until`: never served after it (the token's exp, the
  // store entry's end, and in store mode at most TOKEN_CACHE_SECONDS after `confirmedAt`, when the store
  // or Hydra last confirmed the answer). `fallbackMs`: how long after `confirmedAt` it may stand in for
  // a store that cannot answer (store mode only).
  const memory = new Map();
  const flights = createSingleFlight({ onCoalesced });

  const keyOf = (kind, token) => `${KEY_PREFIX}${kind}:${createHmac("sha256", secret).update(token).digest("base64url")}`;

  const remember = (key, value, until, confirmedAt = now()) => {
    memory.delete(key);
    if (memory.size >= maxEntries) memory.delete(memory.keys().next().value); // oldest first
    memory.set(key, { value, until, confirmedAt, fallbackMs: ttlMs * (1 - FALLBACK_JITTER * random()) });
  };

  // ───────────── circuit breaker ─────────────
  let state = BREAKER_STATES.closed;
  let openUntil = 0;
  let pauses = 0; // consecutive pauses, for the 5 s → 10 s → 30 s steps
  let calls = []; // { at, ok } within the window
  const counted = new WeakSet(); // error objects already counted (one dropped connection = one failure)

  const resetWindow = () => {
    calls = [];
  };
  const pause = (err) => {
    const ms = BREAKER_PAUSES_MS[Math.min(pauses, BREAKER_PAUSES_MS.length - 1)];
    if (state === BREAKER_STATES.closed)
      log({ level: "warn", msg: "token cache store unavailable, using memory only", error: err?.message, retryInSeconds: ms / 1000 });
    state = BREAKER_STATES.open;
    openUntil = now() + ms;
    pauses++;
    resetWindow();
  };
  const record = (ok, err) => {
    if (state !== BREAKER_STATES.closed) return;
    if (!ok && err && typeof err === "object") {
      if (err.connectFailed) return pause(err); // unreachable: no need to wait for a ratio
      if (counted.has(err)) return;
      counted.add(err);
    }
    const t = now();
    calls.push({ at: t, ok });
    // The last N calls within the window: thousands of earlier successes must not dilute an outage.
    while (calls.length && calls[0].at <= t - breakerWindowMs) calls.shift();
    while (calls.length > breakerMinCalls) calls.shift();
    if (ok || calls.length < breakerMinCalls) return;
    const failed = calls.reduce((n, c) => n + (c.ok ? 0 : 1), 0);
    if (failed / calls.length >= breakerFailureRatio) pause(err);
  };
  const probe = () => {
    state = BREAKER_STATES.probing;
    const started = now();
    client
      .command("PING")
      .then(() => {
        onStoreCall("ping", "ok", (now() - started) / 1000);
        state = BREAKER_STATES.closed;
        pauses = 0;
        resetWindow();
        log({ level: "info", msg: "token cache store reachable again" });
      })
      .catch((err) => {
        onStoreCall("ping", err?.timeout ? "timeout" : "error", (now() - started) / 1000);
        pause(err);
      });
  };
  /** True while the store may be used; an expired pause starts one probe and stays false until it succeeds. */
  const storeUsable = () => {
    if (!client) return false;
    if (state === BREAKER_STATES.closed) return true;
    if (state === BREAKER_STATES.open && now() >= openUntil) probe();
    return false;
  };
  // Memory layer in store mode: an answer is served on its own for 1 s after the store (or Hydra)
  // confirmed it, so a revocation marker reaches it within that second. Older ones are asked from the
  // store again; only when the store cannot answer (it failed, or the breaker skips it) does memory
  // stand in, for the entry's jittered fallback age (half to all of TOKEN_CACHE_SECONDS). An outage
  // then does not send every active token to Hydra in the same second, and the answers that replace the
  // fallbacks do not expire together either. A revoked token is accepted at most TOKEN_CACHE_SECONDS
  // after its last confirmation, as before while the store is skipped.
  const freshMs = Math.min(ttlMs, MEMORY_LAYER_MS_WITH_STORE);
  const isFresh = (entry, t) => t - entry.confirmedAt < freshMs;
  const isFallback = (entry, t) => Boolean(entry) && entry.until > t && t - entry.confirmedAt < entry.fallbackMs;
  // A memory entry in store mode is kept at most TOKEN_CACHE_SECONDS after its confirmation.
  const memoryUntil = (until, confirmedAt) => Math.min(until, confirmedAt + ttlMs);

  /** Runs one store command, reporting its outcome to the breaker and the metrics. */
  const storeCall = async (operation, args) => {
    const started = now();
    try {
      const reply = await client.command(...args);
      onStoreCall(operation, "ok", (now() - started) / 1000);
      record(true);
      return reply;
    } catch (err) {
      onStoreCall(operation, err?.timeout ? "timeout" : "error", (now() - started) / 1000);
      record(false, err);
      throw err;
    }
  };

  const parseEntry = (raw) => {
    const m = ENTRY.exec(raw);
    if (!m) return null;
    try {
      const { v, until } = JSON.parse(raw.slice(m[0].length));
      return { v, until };
    } catch {
      return null;
    }
  };

  const HIT = "hit";
  const FALLBACK = "fallback";
  const MISS = [null, "miss"];

  /** [value, "hit" | "fallback" | "miss"]. */
  async function lookup(kind, token) {
    const key = keyOf(kind, token);
    const t = now();
    let hit = memory.get(key);
    if (hit && !(hit.until > t)) {
      memory.delete(key);
      hit = undefined;
    }
    if (!client) return hit ? [hit.value, HIT] : MISS; // memory mode: `until` is the TTL
    if (hit && isFresh(hit, t)) return [hit.value, HIT];
    if (!storeUsable()) return isFallback(hit, t) ? [hit.value, FALLBACK] : MISS;
    return flights.run(key, async () => {
      let raw;
      try {
        raw = await storeCall("lookup", ["EVAL", LOOKUP_SCRIPT, 1, key, REVOKED_PREFIX]);
      } catch {
        // The store could not answer: the last confirmed answer, if it is recent enough.
        const last = memory.get(key);
        return isFallback(last, now()) ? [last.value, FALLBACK] : MISS;
      }
      const entry = typeof raw === "string" ? parseEntry(raw) : null;
      const at = now();
      if (!entry || !(entry.until > at)) {
        memory.delete(key); // gone or revoked in the store: never a fallback afterwards
        return MISS;
      }
      remember(key, entry.v, memoryUntil(entry.until, at), at);
      return [entry.v, HIT];
    });
  }

  return {
    mode,
    enabled: true,

    /** "closed" (store in use), "open" (memory only) or "probing". */
    breakerState: () => (client ? state : BREAKER_STATES.closed),

    /** The cached value for `token`, or null. */
    async get(kind, token) {
      const [value, result] = await lookup(kind, token);
      onLookup(kind, result);
      return value;
    },

    /**
     * Caches `value`, never past `expSeconds` (the token's exp) when given. `meta`: the token's
     * `subject` and `clientId` (revocation markers) and `fetchedAt`, when the answer was asked from
     * Hydra (ms; default now). In store mode an entry without subject or client is kept for
     * TOKEN_CACHE_SECONDS only, since no revocation could reach it.
     */
    async set(kind, token, value, expSeconds, meta = {}) {
      const t = now();
      const exp = Number.isFinite(expSeconds) ? expSeconds * 1000 : Infinity;
      const key = keyOf(kind, token);
      if (!client) {
        const until = Math.min(t + ttlMs, exp);
        if (until > t) remember(key, value, until);
        return;
      }
      const subject = meta.subject ? revocationHash(secret, "s", meta.subject) : "";
      const clientHash = meta.clientId ? revocationHash(secret, "c", meta.clientId) : "";
      const until = Math.min(t + (subject || clientHash ? storeTtlMs : ttlMs), exp);
      if (until <= t) return;
      // The store entry carries when Hydra was asked (revocation markers compare with it); the memory
      // age counts from now, when the answer arrived: counting it from fetchedAt let a slow Hydra hand
      // out half-expired fallbacks, more misses and a slower Hydra still (load test, December 2026).
      const fetchedAt = Math.floor(Number.isFinite(meta.fetchedAt) ? Math.min(meta.fetchedAt, t) : t);
      remember(key, value, memoryUntil(until, t), t);
      if (!storeUsable()) return;
      const entry = `v2:${fetchedAt}:${subject}:${clientHash}:${JSON.stringify({ v: value, until })}`;
      await storeCall("set", ["SET", key, entry, "PX", Math.max(1, Math.ceil(until - t))]).catch(() => {});
    },

    /** Forgets every entry of `token` (a revocation), in this process and in the store. */
    async delete(token) {
      const keys = CACHE_KINDS.map((kind) => keyOf(kind, token));
      for (const key of keys) memory.delete(key);
      if (!client) return;
      try {
        // Tried even while the breaker is open: a revocation matters more than a fast answer.
        await storeCall("delete", ["DEL", ...keys]);
      } catch (err) {
        log({ level: "warn", msg: "revoked token could not be removed from the cache store", error: err.message });
      }
    },

    close() {
      client?.close?.();
    },
  };
}
