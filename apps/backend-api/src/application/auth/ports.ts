// Contracts the administrator sign-in depends on (≈ Thermis.Application/Auth/Interfaces).
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { LoginTransaction, SignInCandidate } from "../../domain/auth/admin-sign-in.js";

/** The portal's OAuth client at Hydra (authorization code + PKCE, confidential). */
export interface AdminOidcClient {
  /** A new authorization request: where to send the browser and the secrets to keep for the callback. */
  beginLogin(): Promise<{ url: string; state: string; codeVerifier: string; nonce: string }>;
  /**
   * Exchanges the code in `callbackUrl` and validates the ID token (state, nonce, PKCE).
   * Returns its claims; throws when anything does not verify.
   */
  completeLogin(
    callbackUrl: URL,
    tx: { state: string; codeVerifier: string; nonce: string },
  ): Promise<Record<string, unknown> & { sub: string }>;
  /** Hydra's end-session endpoint (ends the SSO session too). */
  endSessionUrl(): Promise<string>;
}

export interface LoginTransactionStore {
  purgeExpired(now: Date): Promise<void>;
  save(tx: LoginTransaction): Promise<void>;
  find(state: string): Promise<LoginTransaction | null>;
  delete(state: string): Promise<void>;
}

export interface AdminSessionRepository {
  findBySubject(subject: string): Promise<SignInCandidate | null>;
  findByEmail(email: string): Promise<SignInCandidate | null>;
  /** Claims an invitation: sets the subject and activates the administrator. */
  linkInvitation(id: string, subject: string): Promise<SignInCandidate>;
  createSession(session: {
    tokenHash: string;
    administratorId: string;
    hydraSid: string | null;
    ipAddress: string | null;
    userAgent: string | null;
    expiresAt: Date;
  }): Promise<void>;
  recordLogin(administratorId: string, at: Date): Promise<void>;
  revokeSession(sessionId: string, at: Date): Promise<void>;
  /** Audit record outside any transaction. */
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}

/** Opaque session cookie values; only the hash is stored. */
export interface SessionTokenFactory {
  create(): { token: string; hash: string };
}
