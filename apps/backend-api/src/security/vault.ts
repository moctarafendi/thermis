import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Secret storage abstraction. Values are stored as opaque envelopes; the database
 * never contains plaintext. The default implementation is AES-256-GCM with a
 * key ring from configuration (supports key rotation by key id). In production the
 * key ring should be sourced from a managed KMS / Azure Key Vault secret, or this
 * interface replaced by a KMS-backed implementation (encrypt/decrypt via the KMS API).
 */
export interface SecretVault {
  encrypt(plaintext: string, context: string): string;
  decrypt(envelope: string, context: string): string;
  /** True when the envelope was produced with a key other than the active one. */
  needsReEncryption(envelope: string): boolean;
}

const VERSION = "v1";

export class AesGcmVault implements SecretVault {
  private readonly keys = new Map<string, Buffer>();
  private readonly activeKeyId: string;

  constructor(keyRing: string) {
    const entries = keyRing
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (entries.length === 0) throw new Error("THERMIS_ENCRYPTION_KEYS is empty");
    for (const entry of entries) {
      const idx = entry.indexOf(":");
      if (idx < 1) throw new Error("THERMIS_ENCRYPTION_KEYS entries must be keyId:base64key");
      const id = entry.slice(0, idx);
      const key = Buffer.from(entry.slice(idx + 1), "base64");
      if (key.length !== 32) throw new Error(`Encryption key '${id}' must be 32 bytes`);
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error(`Invalid key id '${id}'`);
      this.keys.set(id, key);
    }
    this.activeKeyId = entries[0]!.slice(0, entries[0]!.indexOf(":"));
  }

  /** `context` is bound as AAD so an envelope cannot be swapped between records. */
  encrypt(plaintext: string, context: string): string {
    const key = this.keys.get(this.activeKeyId)!;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(context, "utf8"));
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, this.activeKeyId, iv.toString("base64url"), ct.toString("base64url"), tag.toString("base64url")].join(".");
  }

  decrypt(envelope: string, context: string): string {
    const parts = envelope.split(".");
    if (parts.length !== 5 || parts[0] !== VERSION) throw new Error("Unsupported secret envelope");
    const [, keyId, iv, ct, tag] = parts as [string, string, string, string, string];
    const key = this.keys.get(keyId);
    if (!key) throw new Error(`Secret was encrypted with unknown key '${keyId}'`);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
  }

  needsReEncryption(envelope: string): boolean {
    return envelope.split(".")[1] !== this.activeKeyId;
  }
}
