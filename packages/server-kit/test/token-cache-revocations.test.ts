import { describe, expect, it } from "vitest";
import {
  createTokenCacheRevocations,
  noTokenCacheRevocations,
  REVOCATION_CLOCK_MARGIN_MS,
  REVOCATION_MARKER_TTL_MS,
  revocationHash,
  revocationMarkerKey,
} from "../src/token-cache-revocations";

function fakeStore() {
  const sets: unknown[][] = [];
  let down = false;
  return {
    sets,
    setDown: (v: boolean) => (down = v),
    on: () => undefined,
    disconnect: () => undefined,
    async set(...args: unknown[]) {
      if (down) throw new Error("Connection is closed.");
      sets.push(args);
      return "OK";
    },
  };
}

describe("token cache revocation markers", () => {
  const secret = "k".repeat(32);

  it("hashes exactly like the gateway (shared test vector with tools/oidc-gateway/test/token-cache.test.mjs)", () => {
    expect(revocationHash(secret, "s", "user-1")).toBe("TpwFuZKHKyacsmFz3IgNmVPimyvdgCOrurZsRRC_AfI");
    expect(revocationHash(secret, "c", "app-a")).toBe("EHt4uSeO4XC1zqIeLaq3ViHJO84eK3qqvIE9qOcoXWc");
    expect(revocationMarkerKey(secret, "s", "user-1")).toBe("thermis:tc:v1:rv:s:TpwFuZKHKyacsmFz3IgNmVPimyvdgCOrurZsRRC_AfI");
  });

  it("writes the revocation time plus the clock margin, kept for 24 hours", async () => {
    const store = fakeStore();
    const marks = createTokenCacheRevocations({
      url: "redis://redis:6379/0",
      keySecret: secret,
      now: () => 1_000_000,
      createClient: () => store as never,
    });
    expect(await marks.revokeSubject("user-1")).toBe(true);
    expect(await marks.revokeClient("app-a")).toBe(true);
    expect(store.sets).toEqual([
      [revocationMarkerKey(secret, "s", "user-1"), String(1_000_000 + REVOCATION_CLOCK_MARGIN_MS), "PX", REVOCATION_MARKER_TTL_MS],
      [revocationMarkerKey(secret, "c", "app-a"), String(1_000_000 + REVOCATION_CLOCK_MARGIN_MS), "PX", REVOCATION_MARKER_TTL_MS],
    ]);
    expect(marks.mode).toBe("store");
  });

  it("never throws when the store is down: reports and returns false", async () => {
    const store = fakeStore();
    const errors: string[] = [];
    const marks = createTokenCacheRevocations({
      url: "redis://redis:6379/0",
      keySecret: secret,
      createClient: () => store as never,
      onError: (e, ctx) => errors.push(`${ctx.kind}:${e.message}`),
    });
    store.setDown(true);
    expect(await marks.revokeSubject("user-1")).toBe(false);
    expect(errors).toEqual(["s:Connection is closed."]);
  });

  it("is a no-op without a store URL, and refuses a store without a long enough secret", async () => {
    expect(createTokenCacheRevocations({})).toBe(noTokenCacheRevocations);
    expect(await noTokenCacheRevocations.revokeClient("x")).toBe(true);
    expect(() => createTokenCacheRevocations({ url: "redis://redis:6379/0", keySecret: "short" })).toThrow(/at least 16/);
  });
});
