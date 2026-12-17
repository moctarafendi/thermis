// Sign-in rules are pure functions: no Hydra or database needed.
import { describe, expect, it } from "vitest";
import {
  canClaimInvitation,
  isExpired,
  refusalReason,
  safeReturnTo,
  toSignInClaims,
  upstreamErrorReason,
} from "../../src/domain/auth/admin-sign-in.js";

describe("safeReturnTo", () => {
  it("keeps same-site portal paths", () => {
    expect(safeReturnTo("/applications")).toBe("/applications");
    expect(safeReturnTo("/applications?tab=all&page=2")).toBe("/applications?tab=all&page=2");
  });
  it("falls back to / for anything that could leave the portal or hit the API", () => {
    for (const v of [
      "//evil.example.com",
      "https://evil.example.com",
      "/api/applications",
      "javascript:alert(1)",
      "/a b",
      "",
      undefined,
      42,
      ["/x"],
    ]) {
      expect(safeReturnTo(v), String(v)).toBe("/");
    }
  });
});

describe("callback", () => {
  it("only tells 'the user declined' apart from other upstream errors", () => {
    expect(upstreamErrorReason("access_denied")).toBe("access_denied");
    expect(upstreamErrorReason("server_error")).toBe("login_failed");
  });
  it("treats a transaction as expired strictly after its expiry", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    expect(isExpired({ expiresAt: new Date("2025-12-31T23:59:59Z") }, now)).toBe(true);
    expect(isExpired({ expiresAt: now }, now)).toBe(false);
  });
  it("normalises the ID token claims", () => {
    expect(toSignInClaims({ sub: "s1", email: "Ana@Example.COM", email_verified: true, sid: "x" })).toEqual({
      subject: "s1",
      email: "ana@example.com",
      emailVerified: true,
      sid: "x",
    });
    expect(toSignInClaims({ sub: "s1", email_verified: "true", sid: 5 })).toEqual({
      subject: "s1",
      email: null,
      emailVerified: false,
      sid: null,
    });
  });
});

describe("who may sign in", () => {
  const claims = { subject: "s1", email: "ana@example.com", emailVerified: true, sid: null };
  const invited = { id: "a1", email: "ana@example.com", subject: null, status: "INVITED" as const };

  it("lets a verified e-mail claim an open invitation", () => {
    expect(canClaimInvitation(invited, claims)).toBe(true);
    expect(canClaimInvitation({ ...invited, status: "ACTIVE" }, claims)).toBe(true);
  });
  it("never links without a verified e-mail, to a suspended or already linked administrator", () => {
    expect(canClaimInvitation(invited, { ...claims, emailVerified: false })).toBe(false);
    expect(canClaimInvitation(invited, { ...claims, email: null })).toBe(false);
    expect(canClaimInvitation({ ...invited, status: "SUSPENDED" }, claims)).toBe(false);
    expect(canClaimInvitation({ ...invited, subject: "other" }, claims)).toBe(false);
    expect(canClaimInvitation(null, claims)).toBe(false);
  });
  it("opens a session for active administrators only", () => {
    expect(refusalReason(null)).toBe("not an administrator");
    expect(refusalReason({ ...invited, status: "SUSPENDED" })).toBe("status SUSPENDED");
    expect(refusalReason({ ...invited, status: "INVITED" })).toBe("status INVITED");
    expect(refusalReason({ ...invited, status: "ACTIVE" })).toBeNull();
  });
});
