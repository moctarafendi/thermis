// Short-lived cache of token lookups: introspection results and userinfo documents.
//
//   TOKEN_CACHE=off      every lookup goes to Hydra (revocation takes effect at once)
//   TOKEN_CACHE=memory   (default) per gateway process; a revoked token can stay "active" for up to
//                        TOKEN_CACHE_SECONDS in the processes that cached it
//   TOKEN_CACHE=store    shared by every gateway instance through Valkey (or Redis): CACHE_STORE_URL,
//                        CACHE_KEY_SECRET; a 1-second memory layer in front of it
//
// Rules: only positive answers are cached (an active token, a 200 userinfo), never past the token's
// exp; keys are an HMAC of the token, so neither memory nor the store ever holds a token; a revocation
// through the gateway deletes the token's entries everywhere. The store is optional at run time:
// when it fails, lookups fall back to memory and Hydra, never to an error.
import { createHmac, randomBytes } from "node:crypto";
import { createRespClient } from "./resp-client.mjs";

export const TOKEN_CACHE_MODES = Object.freeze(["off", "memory", "store"]);
export const CACHE_KINDS = Object.freeze(["introspect", "userinfo"]);
const MEMORY_LAYER_MS_WITH_STORE = 1_000;
const BREAKER_FAILURES = 3;
const BREAKER_OPEN_MS = 30_000;

export function createTokenCache({
  mode = "off",
  ttlMs = 5_000,
  maxEntries = 50_000,
  keySecret = "",
  storeUrl = "",
  storeTimeoutMs = 100,
  store = null,
  log = () => {},
  now = Date.now,
  onLookup = () => {}, // (kind, "hit" | "miss") for metrics
} = {}) {
  if (!TOKEN_CACHE_MODES.includes(mode)) throw new Error(`TOKEN_CACHE must be one of ${TOKEN_CACHE_MODES.join(", ")}`);
  if (mode === "off" || ttlMs <= 0) {
    const none = async () => null;
    return { mode: "off", enabled: false, get: none, set: none, delete: none, close() {} };
  }
  if (mode === "store") {
    if (!storeUrl && !store) throw new Error("TOKEN_CACHE=store needs CACHE_STORE_URL");
    // Every gateway instance must derive the same key from the same token.
    if (String(keySecret).length < 16) throw new Error("TOKEN_CACHE=store needs CACHE_KEY_SECRET (at least 16 characters)");
  }
  const secret = keySecret || randomBytes(32).toString("base64url");
  const client = mode === "store" ? store ?? createRespClient({ url: storeUrl, timeoutMs: storeTimeoutMs }) : null;
  const memoryMaxMs = client ? Math.min(ttlMs, MEMORY_LAYER_MS_WITH_STORE) : ttlMs;
  const memory = new Map(); // key -> { value, until }

  const keyOf = (kind, token) => `thermis:tc:v1:${kind}:${createHmac("sha256", secret).update(token).digest("base64url")}`;

  const remember = (key, value, until) => {
    memory.delete(key);
    if (memory.size >= maxEntries) memory.delete(memory.keys().next().value); // oldest first
    memory.set(key, { value, until });
  };

  // Circuit breaker: after a few failures in a row the store is skipped for a while.
  let failures = 0;
  let openUntil = 0;
  const storeUsable = () => client && now() >= openUntil;
  const storeOk = () => {
    if (failures >= BREAKER_FAILURES) log({ level: "info", msg: "token cache store reachable again" });
    failures = 0;
  };
  const storeFailed = (err) => {
    failures++;
    if (failures === BREAKER_FAILURES) {
      openUntil = now() + BREAKER_OPEN_MS;
      log({ level: "warn", msg: "token cache store unavailable, using memory only", error: err.message, retryInSeconds: BREAKER_OPEN_MS / 1000 });
    } else if (failures > BREAKER_FAILURES) {
      openUntil = now() + BREAKER_OPEN_MS; // the trial after a pause failed too
    }
  };

  async function lookup(kind, token) {
    const key = keyOf(kind, token);
    const t = now();
    const hit = memory.get(key);
    if (hit) {
      if (hit.until > t) return hit.value;
      memory.delete(key);
    }
    if (!storeUsable()) return null;
    try {
      const raw = await client.command("GET", key);
      storeOk();
      if (typeof raw !== "string") return null;
      const { v, until } = JSON.parse(raw);
      if (!(until > now())) return null;
      remember(key, v, Math.min(until, now() + memoryMaxMs));
      return v;
    } catch (err) {
      storeFailed(err);
      return null;
    }
  }

  return {
    mode,
    enabled: true,

    /** The cached value for `token`, or null. */
    async get(kind, token) {
      const value = await lookup(kind, token);
      onLookup(kind, value === null ? "miss" : "hit");
      return value;
    },

    /** Caches `value` for TOKEN_CACHE_SECONDS, never past `expSeconds` (the token's exp) when given. */
    async set(kind, token, value, expSeconds) {
      const t = now();
      const until = Math.min(t + ttlMs, Number.isFinite(expSeconds) ? expSeconds * 1000 : Infinity);
      if (until <= t) return;
      const key = keyOf(kind, token);
      remember(key, value, Math.min(until, t + memoryMaxMs));
      if (!storeUsable()) return;
      try {
        await client.command("SET", key, JSON.stringify({ v: value, until }), "PX", Math.max(1, Math.ceil(until - t)));
        storeOk();
      } catch (err) {
        storeFailed(err);
      }
    },

    /** Forgets every entry of `token` (a revocation), in this process and in the store. */
    async delete(token) {
      const keys = CACHE_KINDS.map((kind) => keyOf(kind, token));
      for (const key of keys) memory.delete(key);
      if (!client) return;
      try {
        await client.command("DEL", ...keys);
        storeOk();
      } catch (err) {
        storeFailed(err);
        log({ level: "warn", msg: "revoked token could not be removed from the cache store", error: err.message });
      }
    },

    close() {
      client?.close?.();
    },
  };
}
