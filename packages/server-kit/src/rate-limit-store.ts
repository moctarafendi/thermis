// Rate limits shared by every replica. express-rate-limit keeps its counters in process memory: with
// N instances every limit is effectively N times higher (e.g. the login app's password-guessing limit). With
// RATE_LIMIT_STORE_URL (redis[s]://[:password@]host:6379[/db], Valkey or Redis) the counters live in
// one place instead. The store is optional at run time: when it cannot be reached the limiter lets
// requests through (passOnStoreError) and the error is logged, so an outage of Valkey never blocks
// sign-ins. Account lockout (failed attempts in PostgreSQL) keeps protecting local accounts meanwhile.
import { Redis } from "ioredis";
import { RedisStore } from "rate-limit-redis";
import type { Options, Store } from "express-rate-limit";

export interface RateLimitStores {
  /** Options to spread into rateLimit({...}) for the limiter `name` (empty = in-memory counters). */
  options(name: string): Partial<Pick<Options, "store" | "passOnStoreError">>;
  /** "memory" or "store". */
  readonly mode: "memory" | "store";
  close(): Promise<void>;
}

/** Counters in memory (no URL) or in Valkey/Redis; key prefix thermis:rl:<service>:<limiter>:. */
export function createRateLimitStores({
  url,
  service,
  onError = () => {},
  createClient = (u: string) =>
    new Redis(u, {
      enableOfflineQueue: false, // fail at once while disconnected (the limiter then passes)
      maxRetriesPerRequest: 1,
      commandTimeout: 500,
      connectTimeout: 2_000,
      retryStrategy: (attempt) => Math.min(attempt * 500, 5_000),
    }),
}: {
  url?: string;
  service: string;
  onError?: (err: Error) => void;
  createClient?: (url: string) => Pick<Redis, "call" | "on" | "disconnect">;
}): RateLimitStores {
  if (!url) return { mode: "memory", options: () => ({}), close: async () => {} };
  const client = createClient(url);
  let lastLogged = 0;
  const report = (err: unknown) => {
    if (Date.now() - lastLogged < 30_000) return; // at most one line per 30 s while it is down
    lastLogged = Date.now();
    onError(err instanceof Error ? err : new Error(String(err)));
  };
  client.on("error", report);

  // init() loads the Lua scripts; when the store is down at start-up it is retried on first use.
  class ResilientStore extends RedisStore {
    override async init(options: Options): Promise<void> {
      try {
        await super.init(options);
      } catch (err) {
        report(err);
      }
    }
  }

  return {
    mode: "store",
    options: (name) => ({
      store: new ResilientStore({
        sendCommand: (command: string, ...args: string[]) => client.call(command, ...args) as Promise<never>,
        prefix: `thermis:rl:${service}:${name}:`,
      }) as Store,
      passOnStoreError: true,
    }),
    close: async () => void client.disconnect(),
  };
}
