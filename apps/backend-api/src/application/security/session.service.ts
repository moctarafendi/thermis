// Use cases for end-user sessions: find a user, see what they consented to, sign them out.
import type { ConsentSessionDto, IdentityDto, SubjectSessionsDto } from "@thermis/shared";
import type { Actor } from "../../context.js";
import { looksLikeSubjectId, type FederatedIdentityView } from "../../domain/security/security.js";
import type { OAuth2ConsentSession } from "../../hydra/hydra-admin.js";
import { noTokenCacheInvalidation } from "../common/ports.js";
import type { AuditTrail, FederatedIdentityRepository, SessionAuthority, TokenCacheInvalidation } from "./ports.js";

/** Most identities returned by one search. */
const SEARCH_LIMIT = 50;

export function toIdentityRow(i: FederatedIdentityView): IdentityDto {
  return {
    subject: i.id,
    email: i.email,
    displayName: i.displayName,
    provider: i.provider.name,
    providerType: i.provider.type,
    lastLoginAt: i.lastLoginAt?.toISOString() ?? null,
  };
}

export function toConsentSessionRow(s: OAuth2ConsentSession): ConsentSessionDto {
  return {
    clientId: s.consent_request?.client?.client_id ?? null,
    clientName: s.consent_request?.client?.client_name ?? null,
    grantedScopes: s.grant_scope ?? [],
    grantedAudience: s.grant_access_token_audience ?? [],
    remember: s.remember ?? false,
    rememberFor: s.remember_for ?? 0,
    handledAt: s.handled_at ? new Date(s.handled_at).toISOString() : null,
  };
}

export class SessionService {
  constructor(
    private readonly sessions: SessionAuthority,
    private readonly identities: FederatedIdentityRepository,
    private readonly auditTrail: AuditTrail,
    private readonly tokenCache: TokenCacheInvalidation = noTokenCacheInvalidation,
  ) {}

  async searchIdentities(q: string | undefined): Promise<IdentityDto[]> {
    return (await this.identities.search(q, SEARCH_LIMIT)).map(toIdentityRow);
  }

  /** The subject's consent sessions in Hydra, plus their Thermis profile when the subject is one of ours. */
  async forSubject(subject: string): Promise<SubjectSessionsDto> {
    const sessions = await this.sessions.listConsentSessions(subject);
    const identity = looksLikeSubjectId(subject) ? await this.identities.findById(subject) : null;
    return {
      subject,
      identity: identity
        ? {
            email: identity.email,
            displayName: identity.displayName,
            provider: identity.provider.name,
            lastLoginAt: identity.lastLoginAt?.toISOString() ?? null,
          }
        : null,
      sessions: sessions.map(toConsentSessionRow),
    };
  }

  /**
   * Revokes the subject's consent for one client (or all clients), and by default also their
   * Hydra login session, so the next authorization asks them to sign in again. The gateway's token
   * cache then stops serving answers cached for the subject's tokens.
   */
  async revoke(subject: string, clientId: string | undefined, revokeLoginSessions: boolean, actor: Actor): Promise<void> {
    await this.sessions.revokeConsentSessions(clientId ? { subject, client: clientId } : { subject, all: true });
    if (revokeLoginSessions) await this.sessions.revokeLoginSessions({ subject });
    await this.tokenCache.revokeSubject(subject);
    await this.auditTrail.record(actor, {
      action: "session.revoked",
      targetType: "subject",
      targetId: subject,
      details: { clientId: clientId ?? "all", revokeLoginSessions },
    });
  }
}
