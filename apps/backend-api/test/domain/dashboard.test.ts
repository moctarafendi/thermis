// Dashboard aggregation is pure: rows in, figures out. No database needed.
import { describe, expect, it } from "vitest";
import {
  applicationFigures,
  hourBuckets,
  outcomeOf,
  providerFigures,
  signInFigures,
  tokenFigures,
  tokenUsageRows,
} from "../../src/domain/dashboard/dashboard.js";

const NOW = Date.parse("2026-03-01T10:42:13Z");

describe("hourBuckets", () => {
  it("returns whole UTC hours, oldest first, ending with the current hour", () => {
    expect(hourBuckets(3, NOW)).toEqual(["2026-03-01T08:00:00.000Z", "2026-03-01T09:00:00.000Z", "2026-03-01T10:00:00.000Z"]);
    expect(hourBuckets(24, NOW)).toHaveLength(24);
  });
});

describe("summary figures", () => {
  it("counts stuck provisioning as failed", () => {
    expect(
      applicationFigures(
        [
          { status: "ACTIVE", count: 4 },
          { status: "FAILED", count: 1 },
          { status: "PROVISIONING", count: 2 },
          { status: "DISABLED", count: 1 },
        ],
        [{ type: "SPA", count: 8 }],
      ),
    ).toEqual({
      total: 8,
      active: 4,
      disabled: 1,
      failed: 3,
      byType: { SPA: 8 },
    });
  });

  it("groups providers by health", () => {
    expect(
      providerFigures([
        { status: "ACTIVE", healthStatus: "HEALTHY" },
        { status: "DRAFT", healthStatus: "UNKNOWN" },
        { status: "ACTIVE", healthStatus: "HEALTHY" },
      ]),
    ).toEqual({ total: 3, active: 2, byHealth: { HEALTHY: 2, UNKNOWN: 1 } });
  });

  it("draws rejected sign-ins as failures in the series but counts them apart", () => {
    const buckets = hourBuckets(2, NOW);
    const at = new Date(buckets[1]!);
    const f = signInFigures(
      [
        { bucket: at, type: "LOGIN_SUCCESS", n: 5 },
        { bucket: at, type: "LOGIN_FAILURE", n: 2 },
        { bucket: at, type: "LOGIN_REJECTED", n: 1 },
        { bucket: at, type: "CONSENT_GRANTED", n: 9 },
      ],
      buckets,
    );
    expect(f.last24h).toEqual({ success: 5, failure: 2, rejected: 1 });
    expect(f.series).toEqual([
      { bucket: buckets[0], success: 0, failure: 0 },
      { bucket: buckets[1], success: 5, failure: 3 },
    ]);
  });

  it("sums token counters by grant type and hour", () => {
    const buckets = hourBuckets(2, NOW);
    const f = tokenFigures(
      [
        { clientId: "a", grantType: "client_credentials", bucketStart: new Date(buckets[0]!), count: 3, denied: 1 },
        { clientId: "b", grantType: "client_credentials", bucketStart: new Date(buckets[1]!), count: 2, denied: 0 },
        { clientId: "b", grantType: "refresh_token", bucketStart: new Date(buckets[1]!), count: 4, denied: 0 },
      ],
      buckets,
    );
    expect(f).toEqual({
      last24h: 9,
      denied24h: 1,
      byGrantType: { client_credentials: 5, refresh_token: 4 },
      series: [
        { bucket: buckets[0], count: 3 },
        { bucket: buckets[1], count: 6 },
      ],
    });
  });
});

describe("token usage rows", () => {
  it("groups per client and grant, largest first, then by name", () => {
    const h = (n: number) => new Date(NOW - n * 3600_000);
    const rows = tokenUsageRows(
      [
        { clientId: "c2", grantType: "client_credentials", bucketStart: h(2), count: 5, denied: 0 },
        { clientId: "c1", grantType: "client_credentials", bucketStart: h(1), count: 5, denied: 1 },
        { clientId: "c2", grantType: "client_credentials", bucketStart: h(0), count: 1, denied: 0 },
      ],
      new Map([["c1", { id: "app1", name: "Alpha" }]]),
    );
    expect(rows.map((r) => [r.clientId, r.applicationName, r.count, r.denied])).toEqual([
      ["c2", null, 6, 0],
      ["c1", "Alpha", 5, 1],
    ]);
    expect(rows[0]!.lastBucket).toBe(h(0).toISOString());
  });

  it("maps unknown event types to failure", () => {
    expect(outcomeOf("LOGIN_REJECTED")).toBe("rejected");
    expect(outcomeOf("SOMETHING_NEW")).toBe("failure");
  });
});
