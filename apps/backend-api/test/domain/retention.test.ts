import { describe, expect, it } from "vitest";
import { RETAINED_TABLES, RETENTION_CLASS, retentionCutoffs } from "../../src/domain/retention/retention.js";

const now = new Date("2026-12-12T00:00:00Z");

describe("retention cutoffs", () => {
  it("keeps AuthEvent for the short period and every other table for the long one", () => {
    const c = retentionCutoffs({ shortDays: 180, longDays: 365 }, now);
    expect(c.AuthEvent.toISOString()).toBe("2026-06-15T00:00:00.000Z");
    for (const t of RETAINED_TABLES.filter((t) => t !== "AuthEvent")) expect(c[t].toISOString()).toBe("2025-12-12T00:00:00.000Z");
  });

  it("only AuthEvent is fast-growing", () => {
    expect(
      Object.entries(RETENTION_CLASS)
        .filter(([, c]) => c === "short")
        .map(([t]) => t),
    ).toEqual(["AuthEvent"]);
  });
});
