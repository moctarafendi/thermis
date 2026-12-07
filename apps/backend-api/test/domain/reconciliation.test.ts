// Reconciliation rules are pure functions: no database or Hydra needed.
import { describe, expect, it } from "vitest";
import { assertCanDeleteOrphan, driftDetail, driftedFields, emptyReport } from "../../src/domain/reconciliation/reconciliation.js";
import { AppError } from "../../src/lib/errors.js";

describe("drift", () => {
  it("lists the top-level fields that differ from what Thermis wrote", () => {
    const expected = { client_name: "App", redirect_uris: ["https://a/cb"], scope: "openid" };
    expect(driftedFields(expected, { ...expected, client_name: "Changed", scope: "openid" })).toEqual(["client_name"]);
    expect(driftedFields(expected, { ...expected, redirect_uris: ["https://a/cb", "https://evil/cb"] })).toEqual(["redirect_uris"]);
    expect(driftedFields(expected, expected)).toEqual([]);
  });

  it("cannot name fields without a recorded document", () => {
    expect(driftedFields(undefined, { client_name: "x" })).toEqual([]);
    expect(driftDetail([])).toBe("Changed outside Thermis: unknown fields");
    expect(driftDetail(["client_name", "scope"])).toBe("Changed outside Thermis: client_name, scope");
  });

  it("starts an empty report at the given time", () => {
    expect(emptyReport(new Date("2026-01-02T03:04:05Z"))).toEqual({
      checkedAt: "2026-01-02T03:04:05.000Z",
      inSync: 0,
      drifted: [],
      missingInHydra: [],
      orphanedInHydra: [],
      unmanagedInHydra: [],
      staleProvisioning: [],
    });
  });
});

describe("orphan deletion", () => {
  const fails = (fn: () => void, status: number, message: string) => {
    try {
      fn();
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(status);
      expect((err as AppError).message).toBe(message);
      return;
    }
    throw new Error("expected an error");
  };

  it("only removes clients Thermis created that no application owns", () => {
    fails(() => assertCanDeleteOrphan(true, true, { managed: true }), 409, "Client is not orphaned");
    fails(() => assertCanDeleteOrphan(false, false, undefined), 404, "OAuth client not found");
    fails(() => assertCanDeleteOrphan(false, true, undefined), 409, "Only clients created by Thermis can be removed here");
    fails(() => assertCanDeleteOrphan(false, true, { managed: false }), 409, "Only clients created by Thermis can be removed here");
    expect(() => assertCanDeleteOrphan(false, true, { managed: true })).not.toThrow();
  });
});
