// Revocation markers for the OIDC gateway's shared token cache (tools/oidc-gateway/src/token-cache.mjs,
// TOKEN_CACHE=store). The gateway keeps introspection results and userinfo documents in Redis for
// CACHE_STORE_TTL_SECONDS (default 5 minutes). When the management API revokes a subject's sessions or
// a client's tokens in Hydra, it writes a marker here; the gateway's lookup script ignores every cached
// answer that was fetched from Hydra before the marker, so the revocation applies within the
// gateway's 1-second memory layer instead of the cache TTL.
//
// Shared with the gateway (keep in step): the key prefix, the HMAC (CACHE_KEY_SECRET over
// "s:<subject>" or "c:<client id>", base64url) and the value (a time in milliseconds).
import { createHmac } from "node:crypto";
import { Redis } from "ioredis";

export const TOKEN_CACHE_REVOKED_PREFIX = "thermis:tc:v1:rv:";
/**
 * Answers fetched up to this long AFTER the revocation are ignored too: the API and the gateway run
 * on different servers, and a gateway clock ahead of the API's would otherwise keep a stale answer.
 * Costs nothing but a few seconds without cache for the revoked subject or client.
 */
export const REVOCATION_CLOCK_MARGIN_MS = 5_000;
/** Longer than the gateway's largest store TTL (1 hour), so a marker outlives every entry it hides. */
export const REVOCATION_MARKER_TTL_MS = 24 * 60 * 60 * 1000;

export type RevocationKind = "s" | "c";

export const revocationHash = (secret: string, kind: RevocationKind, id: string) =>
  createHmac("sha256", secret).update(`${kind}:${id}`).digest("base64url");
export const revocationMarkerKey = (secret: string, kind: RevocationKind, id: string) =>
  `${TOKEN_CACHE_REVOKED_PREFIX}${kind}:${revocationHash(secret, kind, id)}`;

export interface TokenCacheRevocations {
  /** Every cached answer for the subject's tokens stops being served. Never throws: false = not recorded. */
  revokeSubject(subject: string): Promise<boolean>;
  /** Every cached answer for the client's tokens stops being served. Never throws: false = not recorded. */
  revokeClient(clientId: string): Promise<boolean>;
  /** "off" when no store is configured (the gateway then uses memory or no cache). */
  readonly mode: "off" | "store";
  close(): Promise<void>;
}

export const noTokenCacheRevocations: TokenCacheRevocations = {
  mode: "off",
  revokeSubject: async () => true,
  revokeClient: async () => true,
  close: async () => {},
};

type MarkerClient = Pick<Redis, "set" | "on" | "disconnect">;

export function createTokenCacheRevocations({
  url,
  keySecret,
  onError = () => {},
  now = Date.now,
  createClient = (u: string) =>
    new Redis(u, {
      maxRetriesPerRequest: 1,
      commandTimeout: 1_000,
      connectTimeout: 2_000,
      retryStrategy: (attempt) => Math.min(attempt * 500, 5_000),
    }),
}: {
  /** The gateway's CACHE_STORE_URL; unset = no markers. */
  url?: string;
  /** The gateway's CACHE_KEY_SECRET (at least 16 characters). */
  keySecret?: string;
  onError?: (err: Error, context: { kind: RevocationKind }) => void;
  now?: () => number;
  createClient?: (url: string) => MarkerClient;
}): TokenCacheRevocations {
  if (!url) return noTokenCacheRevocations;
  if (!keySecret || keySecret.length < 16)
    throw new Error(
      "TOKEN_CACHE_KEY_SECRET (the gateway's CACHE_KEY_SECRET, at least 16 characters) is required with TOKEN_CACHE_STORE_URL",
    );
  const client = createClient(url);
  client.on("error", () => undefined); // reported per marker below; ioredis reconnects by itself

  const mark = async (kind: RevocationKind, id: string) => {
    try {
      await client.set(
        revocationMarkerKey(keySecret, kind, id),
        String(now() + REVOCATION_CLOCK_MARGIN_MS),
        "PX",
        REVOCATION_MARKER_TTL_MS,
      );
      return true;
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)), { kind });
      return false;
    }
  };

  return {
    mode: "store",
    revokeSubject: (subject) => mark("s", subject),
    revokeClient: (clientId) => mark("c", clientId),
    close: async () => client.disconnect(),
  };
}
