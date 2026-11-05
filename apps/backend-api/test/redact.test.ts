import { describe, expect, it } from "vitest";
import { REDACTED, redact } from "../src/security/redact.js";
import { AesGcmVault } from "../src/security/vault.js";
import { hashPassword, verifyPassword } from "../src/security/password.js";
import { parseGoDuration, hashClient } from "../src/hydra/client-mapper.js";

describe("redact", () => {
  it("removes secrets at any depth but keeps configuration sections", () => {
    const out = redact({
      clientSecret: "s3cr3t",
      client_secret: "x",
      password: "p",
      token: { accessTokenTtl: 600, tokenPolicyId: "abc" },
      nested: { refresh_token: "r", jwks: { keys: [{ kid: "k", d: "private" }] } },
      tokenEndpoint: "https://idp/token",
      idToken: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig",
    });
    expect(out.clientSecret).toBe(REDACTED);
    expect(out.client_secret).toBe(REDACTED);
    expect(out.password).toBe(REDACTED);
    expect(out.token).toEqual({ accessTokenTtl: 600, tokenPolicyId: "abc" });
    expect(out.nested.refresh_token).toBe(REDACTED);
    expect(out.nested.jwks.keys[0]).toEqual({ kid: "k", d: REDACTED });
    expect(out.tokenEndpoint).toBe("https://idp/token");
    expect(out.idToken).toBe(REDACTED);
  });

  it("redacts bare JWT strings even under innocuous keys", () => {
    expect(redact({ note: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc" }).note).toBe(REDACTED);
  });
});

describe("AesGcmVault", () => {
  const k1 = Buffer.alloc(32, 1).toString("base64");
  const k2 = Buffer.alloc(32, 2).toString("base64");
  it("round-trips, binds context and supports key rotation", () => {
    const old = new AesGcmVault(`k1:${k1}`);
    const env = old.encrypt("secret", "idp:1");
    expect(env).not.toContain("secret");
    expect(() => old.decrypt(env, "idp:2")).toThrow();
    const rotated = new AesGcmVault(`k2:${k2},k1:${k1}`);
    expect(rotated.decrypt(env, "idp:1")).toBe("secret");
    expect(rotated.needsReEncryption(env)).toBe(true);
    expect(rotated.needsReEncryption(rotated.encrypt("x", "c"))).toBe(false);
  });
});

describe("password hashing", () => {
  it("verifies scrypt hashes", async () => {
    const h = await hashPassword("Correct-Horse-1");
    expect(await verifyPassword("Correct-Horse-1", h)).toBe(true);
    expect(await verifyPassword("wrong", h)).toBe(false);
  });
});

describe("client mapper", () => {
  it("parses Go durations", () => {
    expect(parseGoDuration("1h0m0s")).toBe(3600);
    expect(parseGoDuration("20m")).toBe(1200);
    expect(parseGoDuration("900s")).toBe(900);
    expect(parseGoDuration("")).toBeNull();
  });
  it("hashes clients independent of array order and duration format", () => {
    expect(hashClient({ grant_types: ["a", "b"], authorization_code_grant_access_token_lifespan: "1h0m0s" })).toBe(
      hashClient({ grant_types: ["b", "a"], authorization_code_grant_access_token_lifespan: "3600s" }),
    );
  });
});
