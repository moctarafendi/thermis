import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { EncryptJWT, jwtDecrypt } from "jose";

/**
 * Short-lived federation transaction (state, nonce, PKCE verifier, login challenge),
 * kept client-side in an encrypted + authenticated cookie (JWE dir/A256GCM).
 * Each transaction gets its own cookie keyed by a prefix of `state`, so parallel
 * logins in several tabs do not clobber each other.
 *
 * The cookie alone cannot be made single use (a recorded copy decrypts until it expires), so the
 * callback also marks the transaction used through the management API: see transactionUseId().
 */
export interface FederationTx {
  challenge: string;
  provider: string;
  state: string;
  nonce: string;
  verifier: string | null;
  /** E-mail typed on the e-mail-first page: the upstream account must match it. */
  expectedEmail?: string | null;
  /** True when this attempt already asked the provider to re-authenticate (prompt=login). */
  forced?: boolean;
}

/** Id under which a transaction is marked used: SHA-256 of its state, so the state is never stored. */
export function transactionUseId(state: string): string {
  return createHash("sha256").update(state).digest("base64url");
}

export class TransactionStore {
  private readonly key: Uint8Array;

  /** `ttlSeconds`: FEDERATION_TRANSACTION_SECONDS. */
  constructor(
    secretB64: string,
    private readonly secure: boolean,
    private readonly ttlSeconds: number,
  ) {
    this.key = new Uint8Array(Buffer.from(secretB64, "base64"));
  }

  private name(state: string) {
    return `${this.secure ? "__Host-" : ""}thermis_fed_${state.slice(0, 12)}`;
  }

  async save(res: Response, tx: FederationTx) {
    const jwe = await new EncryptJWT({ ...tx })
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSeconds}s`)
      .encrypt(this.key);
    res.cookie(this.name(tx.state), jwe, {
      httpOnly: true,
      secure: this.secure,
      sameSite: "lax",
      path: "/",
      maxAge: this.ttlSeconds * 1000,
    });
  }

  /** The transaction of `state` (and when it expires), clearing its cookie; null if absent or invalid. */
  async take(req: Request, res: Response, state: string): Promise<(FederationTx & { expiresAt: Date }) | null> {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(state)) return null;
    const name = this.name(state);
    const value = req.cookies?.[name] as string | undefined;
    res.clearCookie(name, { httpOnly: true, secure: this.secure, sameSite: "lax", path: "/" });
    if (!value) return null;
    try {
      const { payload } = await jwtDecrypt(value, this.key);
      const tx = payload as unknown as FederationTx;
      // The cookie is bound to the state it was issued for.
      if (tx.state !== state) return null;
      return { ...tx, expiresAt: new Date((payload.exp ?? Math.floor(Date.now() / 1000) + this.ttlSeconds) * 1000) };
    } catch {
      return null;
    }
  }
}

/**
 * "Password accepted, second step pending" of a local account: kept in one encrypted + authenticated
 * cookie (JWE dir/A256GCM), valid for a few minutes. It binds the second step to the login challenge
 * and to the account whose password was verified, so the steps cannot be reached without the password.
 */
export interface MfaPending {
  challenge: string;
  accountId: string;
  email: string;
  displayName: string;
  providerId: string;
  remember: boolean;
  stage: "enroll" | "verify" | "codes_shown";
}

export class MfaPendingStore {
  private readonly key: Uint8Array;

  constructor(
    secretB64: string,
    private readonly secure: boolean,
    private readonly ttlSeconds = 300,
  ) {
    this.key = new Uint8Array(Buffer.from(secretB64, "base64"));
  }

  private get name() {
    return `${this.secure ? "__Host-" : ""}thermis_mfa`;
  }

  async save(res: Response, p: MfaPending) {
    const jwe = await new EncryptJWT({ ...p })
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSeconds}s`)
      .encrypt(this.key);
    res.cookie(this.name, jwe, { httpOnly: true, secure: this.secure, sameSite: "lax", path: "/", maxAge: this.ttlSeconds * 1000 });
  }

  /** The pending second step; null when the cookie is absent, expired or cannot be decrypted. */
  async read(req: Request): Promise<MfaPending | null> {
    const value = req.cookies?.[this.name] as string | undefined;
    if (!value) return null;
    try {
      const { payload } = await jwtDecrypt(value, this.key);
      const p = payload as unknown as MfaPending;
      return typeof p.challenge === "string" && typeof p.accountId === "string" ? p : null;
    } catch {
      return null;
    }
  }

  clear(res: Response) {
    res.clearCookie(this.name, { httpOnly: true, secure: this.secure, sameSite: "lax", path: "/" });
  }
}

/** Double-submit CSRF token for the login, consent and logout forms. */
export class Csrf {
  constructor(private readonly secure: boolean) {}
  private get name() {
    return `${this.secure ? "__Host-" : ""}thermis_csrf`;
  }
  issue(req: Request, res: Response): string {
    let token = req.cookies?.[this.name] as string | undefined;
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      token = randomBytes(32).toString("base64url");
      res.cookie(this.name, token, { httpOnly: true, secure: this.secure, sameSite: "strict", path: "/" });
    }
    return token;
  }
  verify(req: Request): boolean {
    const cookie = (req.cookies?.[this.name] as string | undefined) ?? "";
    const sent = typeof req.body?._csrf === "string" ? (req.body._csrf as string) : "";
    return cookie.length === 43 && sent.length === 43 && timingSafeEqual(Buffer.from(cookie), Buffer.from(sent));
  }
}
