// The failure entry is a pure function: no database needed.
import { describe, expect, it } from "vitest";
import { failureEntry } from "../../src/domain/audit/audit-entry.js";

describe("failureEntry", () => {
  it("marks the outcome as FAILURE and adds the trimmed error message to the details", () => {
    const entry = failureEntry(
      { action: "application.created", targetType: "application", targetId: "a1", details: { step: "hydra" } },
      new Error("x".repeat(600)),
    );
    expect(entry).toMatchObject({ action: "application.created", targetType: "application", targetId: "a1", outcome: "FAILURE" });
    expect(entry.details).toEqual({ step: "hydra", error: "x".repeat(500) });
  });

  it("works without details or without an Error object", () => {
    expect(failureEntry({ action: "a", targetType: "t" }, new Error("boom")).details).toEqual({ error: "boom" });
    expect(failureEntry({ action: "a", targetType: "t" }, "not an error").details).toEqual({ error: undefined });
  });
});
