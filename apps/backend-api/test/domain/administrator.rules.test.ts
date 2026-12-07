// Administrator rules are pure functions: no database needed.
import { describe, expect, it } from "vitest";
import { assertCanDelete, assertCanUpdate, isLocked } from "../../src/domain/administrators/administrator.js";

const superAdmin = { id: "me", roles: ["SUPER_ADMIN"] };
const SELF = "You cannot suspend yourself or remove your own Super Administrator role";

describe("self-protection", () => {
  it("stops administrators from suspending or demoting themselves", () => {
    expect(() => assertCanUpdate(superAdmin, "me", { status: "SUSPENDED" })).toThrow(SELF);
    expect(() => assertCanUpdate(superAdmin, "me", { roles: ["AUDITOR"] })).toThrow(SELF);
    expect(() => assertCanUpdate(superAdmin, "me", { roles: ["SUPER_ADMIN", "AUDITOR"] })).not.toThrow();
    expect(() => assertCanUpdate(superAdmin, "me", { status: "ACTIVE" })).not.toThrow();
    expect(() => assertCanUpdate(superAdmin, "me", {})).not.toThrow();
  });

  it("allows the same changes on other administrators", () => {
    expect(() => assertCanUpdate(superAdmin, "other", { status: "SUSPENDED", roles: ["AUDITOR"] })).not.toThrow();
  });

  it("only guards the Super Administrator role of someone who has it", () => {
    expect(() => assertCanUpdate({ id: "me", roles: ["IDENTITY_ADMIN"] }, "me", { roles: ["AUDITOR"] })).not.toThrow();
  });

  it("stops administrators from deleting themselves", () => {
    expect(() => assertCanDelete(superAdmin, "me")).toThrow("You cannot delete yourself");
    expect(() => assertCanDelete(superAdmin, "other")).not.toThrow();
  });
});

describe("local account lock", () => {
  const now = new Date("2026-01-01T12:00:00Z");
  it("is locked only while lockedUntil is in the future", () => {
    expect(isLocked({ lockedUntil: null }, now)).toBe(false);
    expect(isLocked({ lockedUntil: new Date("2026-01-01T12:00:01Z") }, now)).toBe(true);
    expect(isLocked({ lockedUntil: now }, now)).toBe(false);
    expect(isLocked({ lockedUntil: new Date("2026-01-01T11:59:59Z") }, now)).toBe(false);
  });
});
