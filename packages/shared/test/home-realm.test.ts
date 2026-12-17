import { describe, expect, it } from "vitest";
import { emailDomainInputSchema, emailDomainOf, normaliseEmail } from "../src";

describe("normaliseEmail", () => {
  it("lower-cases and trims valid addresses", () => {
    expect(normaliseEmail("  Budi.Santoso@AI.Astra.co.id ")).toBe("budi.santoso@ai.astra.co.id");
  });
  it.each(["", "budi", "budi@", "@ai.astra.co.id", "a@b", "a b@astra.co.id", "x'@astra.co.id' or 1 eq 1", "a@@astra.co.id", 42, null])(
    "rejects %s",
    (v) => {
      expect(normaliseEmail(v)).toBeNull();
    },
  );
  it("keeps apostrophes that are legal in local parts (Graph filters must escape them)", () => {
    expect(normaliseEmail("o'neil@astra.co.id")).toBe("o'neil@astra.co.id");
  });
  it("extracts the domain", () => {
    expect(emailDomainOf("budi@ai.astra.co.id")).toBe("ai.astra.co.id");
  });
});

describe("emailDomainInputSchema", () => {
  const providerId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  it("normalises '@Domain' to a lowercase domain", () => {
    expect(emailDomainInputSchema.parse({ domain: " @AI.Astra.co.id ", providerId }).domain).toBe("ai.astra.co.id");
  });
  it("rejects non-domains", () => {
    expect(emailDomainInputSchema.safeParse({ domain: "astra", providerId }).success).toBe(false);
    expect(emailDomainInputSchema.safeParse({ domain: "budi@astra.co.id", providerId }).success).toBe(false);
  });
});
