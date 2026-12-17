// Administrator sign-in. The portal is itself an OAuth client of Hydra (dogfooding): administrators
// authenticate through the same login/consent app and upstream identity providers as any other user.
// The API acts as a confidential BFF: tokens never reach the browser, only an opaque session cookie.
import type { Actor } from "../../context.js";
import {
  canClaimInvitation,
  isExpired,
  refusalReason,
  safeReturnTo,
  toSignInClaims,
  upstreamErrorReason,
  type SignInFailure,
} from "../../domain/auth/admin-sign-in.js";
import type { AdminOidcClient, AdminSessionRepository, LoginTransactionStore, SessionTokenFactory } from "./ports.js";

/** Where the request came from (for the session row and the audit entry). */
export interface RequestInfo {
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string;
}

export type CallbackResult = { ok: false; reason: SignInFailure } | { ok: true; returnTo: string; sessionToken: string };

const MAX_USER_AGENT_LENGTH = 300;

export class AdminSignInService {
  constructor(
    private readonly oidc: AdminOidcClient,
    private readonly transactions: LoginTransactionStore,
    private readonly admins: AdminSessionRepository,
    private readonly tokens: SessionTokenFactory,
    private readonly sessionTtlMs: number,
    private readonly log: { warn(obj: object, msg: string): void },
    /** ADMIN_LOGIN_TRANSACTION_SECONDS, in ms: how long a started sign-in can be completed. */
    private readonly transactionTtlMs: number,
  ) {}

  /** Starts a sign-in; returns the Hydra authorization URL to redirect to. */
  async startLogin(returnTo: unknown): Promise<string> {
    const { url, state, codeVerifier, nonce } = await this.oidc.beginLogin();
    await this.transactions.purgeExpired(new Date());
    await this.transactions.save({
      id: state,
      codeVerifier,
      nonce,
      returnTo: safeReturnTo(returnTo),
      expiresAt: new Date(Date.now() + this.transactionTtlMs),
    });
    return url;
  }

  /**
   * Handles Hydra's redirect back. `callbackUrl` is the full callback URL as Hydra built it.
   * On success a session is opened and its (unhashed) token returned for the cookie.
   */
  async completeLogin(query: { state?: unknown; error?: unknown }, callbackUrl: URL, request: RequestInfo): Promise<CallbackResult> {
    const state = typeof query.state === "string" ? query.state : "";
    if (typeof query.error === "string") return { ok: false, reason: upstreamErrorReason(query.error) };
    const tx = state ? await this.transactions.find(state) : null;
    if (!tx || isExpired(tx, new Date())) return { ok: false, reason: "expired" };
    await this.transactions.delete(state);

    let claims;
    try {
      claims = toSignInClaims(await this.oidc.completeLogin(callbackUrl, { state, codeVerifier: tx.codeVerifier, nonce: tx.nonce }));
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "admin login code exchange failed");
      return { ok: false, reason: "login_failed" };
    }

    let admin = await this.admins.findBySubject(claims.subject);
    if (!admin && claims.email && claims.emailVerified) {
      const invited = await this.admins.findByEmail(claims.email);
      if (canClaimInvitation(invited, claims)) admin = await this.admins.linkInvitation(invited.id, claims.subject);
    }
    const actor: Actor = { type: "ADMIN", id: admin?.id ?? null, email: admin?.email ?? claims.email, ...request };
    const refused = refusalReason(admin);
    if (refused || !admin) {
      await this.admins.audit(actor, {
        action: "admin.login",
        targetType: "administrator",
        targetId: admin?.id ?? null,
        targetName: claims.email,
        outcome: "FAILURE",
        details: { reason: refused, subject: claims.subject },
      });
      return { ok: false, reason: "not_authorized" };
    }

    const { token, hash } = this.tokens.create();
    await this.admins.createSession({
      tokenHash: hash,
      administratorId: admin.id,
      hydraSid: claims.sid,
      ipAddress: request.ipAddress,
      userAgent: request.userAgent?.slice(0, MAX_USER_AGENT_LENGTH) ?? null,
      expiresAt: new Date(Date.now() + this.sessionTtlMs),
    });
    await this.admins.recordLogin(admin.id, new Date());
    await this.admins.audit(actor, { action: "admin.login", targetType: "administrator", targetId: admin.id, targetName: admin.email });
    return { ok: true, returnTo: tx.returnTo, sessionToken: token };
  }

  /** Ends the Thermis session (when there is one) and returns Hydra's end-session URL for the SSO session. */
  async logout(
    session: { sessionId: string; adminId: string; email: string } | null,
    request: Omit<RequestInfo, "userAgent">,
  ): Promise<string> {
    if (session) {
      await this.admins.revokeSession(session.sessionId, new Date());
      await this.admins.audit(
        { type: "ADMIN", id: session.adminId, email: session.email, ipAddress: request.ipAddress, requestId: request.requestId },
        { action: "admin.logout", targetType: "administrator", targetId: session.adminId, targetName: session.email },
      );
    }
    return this.oidc.endSessionUrl();
  }
}
