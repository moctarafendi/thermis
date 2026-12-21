// TOTP (RFC 6238) and recovery-code rules are pure functions.
import { describe, expect, it } from "vitest";
import {
  hashRecoveryCode,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  otpauthUri,
  totpCode,
  totpStep,
} from "../../src/domain/login/totp.js";

const S = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("totp", () => {
  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ])("RFC 6238 vector at T=%i", (t, code) => expect(totpCode(S, totpStep(new Date(t * 1000)))).toBe(code));

  it("accepts one step of clock drift and never an old or replayed step", () => {
    const now = new Date(1111111111 * 1000); // step 37037037
    expect(matchTotp(S, "081804", now, null)).toBe(37037036);
    expect(matchTotp(S, "050 471", now, null)).toBe(37037037);
    expect(matchTotp(S, "050471", now, 37037037)).toBeNull();
    expect(matchTotp(S, "000000", now, null)).toBeNull();
  });

  it("rejects codes that are not exactly 6 digits", () => {
    const now = new Date(1111111111 * 1000);
    expect(matchTotp(S, "05047", now, null)).toBeNull();
    expect(matchTotp(S, "0504711", now, null)).toBeNull();
    expect(matchTotp(S, "abcdef", now, null)).toBeNull();
  });

  it("builds the otpauth URI", () =>
    expect(otpauthUri(S, "a@b.c")).toBe(`otpauth://totp/Thermis:a%40b.c?secret=${S}&issuer=Thermis&algorithm=SHA1&digits=6&period=30`));

  it("makes 10 distinct formatted recovery codes and hashes them case- and dash-insensitively", () => {
    const codes = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}(-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}){3}$/);
    expect(hashRecoveryCode(codes[0]!.toLowerCase().replaceAll("-", " "))).toBe(hashRecoveryCode(codes[0]!));
  });

  it("makes 32-character Base32 secrets", () => expect(newTotpSecret()).toMatch(/^[A-Z2-7]{32}$/));
});
