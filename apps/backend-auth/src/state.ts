import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { EncryptJWT, jwtDecrypt } from "jose";

/**
 * Short-lived federation transaction (state, nonce, PKCE verifier, login challenge),
 * kept client-side in an encrypted + authenticated cookie (JWE dir/A256GCM).
 * Each transaction gets its own cookie keyed by a prefix of `state`, so parallel
 * logins in several tabs do not clobber each other.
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

const TX_TTL_SECONDS = 600;

export class TransactionStore {
  private readonly key: Uint8Array;

  constructor(secretB64: string, private readonly secure: boolean) {
    this.key = new Uint8Array(Buffer.from(secretB64, "base64"));
  }

  private name(state: string) {
    return `${this.secure ? "__Host-" : ""}thermis_fed_${state.slice(0, 12)}`;
  }

  async save(res: Response, tx: FederationTx) {
    const jwe = await new EncryptJWT({ ...tx })
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .setIssuedAt()
      .setExpirationTime(`${TX_TTL_SECONDS}s`)
      .encrypt(this.key);
    res.cookie(this.name(tx.state), jwe, { httpOnly: true, secure: this.secure, sameSite: "lax", path: "/", maxAge: TX_TTL_SECONDS * 1000 });
  }

  async take(req: Request, res: Response, state: string): Promise<FederationTx | null> {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(state)) return null;
    const name = this.name(state);
    const value = req.cookies?.[name] as string | undefined;
    res.clearCookie(name, { httpOnly: true, secure: this.secure, sameSite: "lax", path: "/" });
    if (!value) return null;
    try {
      const { payload } = await jwtDecrypt(value, this.key);
      const tx = payload as unknown as FederationTx;
      // The cookie is bound to the state it was issued for.
      return tx.state === state ? tx : null;
    } catch {
      return null;
    }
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
