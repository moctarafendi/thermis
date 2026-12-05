import { pbkdf2 as pbkdf2Cb, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Port of `System.Web.Helpers.Crypto.HashPassword` / `VerifyHashedPassword` (ASP.NET Web Pages,
 * also "ASP.NET Identity V2"), which Duende used for the PasswordHistory table and for the
 * PasswordHistory API key. Kept byte-compatible so that Duende rows and the API key already
 * configured in Azure AD B2C keep working:
 *
 *   base64( 0x00 | salt (16 bytes) | PBKDF2-HMAC-SHA1(password as UTF-8, salt, 1000 iterations, 32 bytes) )
 *
 * This format is weak by today's standards (SHA-1, 1000 iterations). It is used here only because
 * compatibility with Duende was required; do not use it for anything new.
 */

const FORMAT_MARKER = 0x00;
const SALT_BYTES = 16;
const SUBKEY_BYTES = 32;
const ITERATIONS = 1000;
const HASH_BYTES = 1 + SALT_BYTES + SUBKEY_BYTES;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const pbkdf2 = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    pbkdf2Cb(Buffer.from(password, "utf8"), salt, ITERATIONS, SUBKEY_BYTES, "sha1", (err, key) => (err ? reject(err) : resolve(key))),
  );

/** `Crypto.HashPassword(password)`: a new random salt every call. */
export async function aspNetHashPassword(password: string, salt: Buffer = randomBytes(SALT_BYTES)): Promise<string> {
  if (salt.length !== SALT_BYTES) throw new Error(`salt must be ${SALT_BYTES} bytes`);
  const subkey = await pbkdf2(password, salt);
  return Buffer.concat([Buffer.from([FORMAT_MARKER]), salt, subkey]).toString("base64");
}

/**
 * `Crypto.VerifyHashedPassword(hashedPassword, password)`. Where .NET throws (null arguments,
 * malformed base64) this returns false instead.
 */
export async function aspNetVerifyHashedPassword(hashedPassword: unknown, password: unknown): Promise<boolean> {
  if (typeof hashedPassword !== "string" || typeof password !== "string") return false;
  const value = hashedPassword.trim();
  if (value.length % 4 !== 0 || !BASE64_RE.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== HASH_BYTES || bytes[0] !== FORMAT_MARKER) return false;
  const salt = bytes.subarray(1, 1 + SALT_BYTES);
  const expected = bytes.subarray(1 + SALT_BYTES);
  const actual = await pbkdf2(password, salt);
  return timingSafeEqual(actual, expected);
}
