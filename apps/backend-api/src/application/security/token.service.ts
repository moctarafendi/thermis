// Use cases for issued tokens: inspect one, revoke all of a client.
import type { Actor } from "../../context.js";
import type { IntrospectedOAuth2Token } from "../../hydra/hydra-admin.js";
import { AppError } from "../../lib/errors.js";
import { noTokenCacheInvalidation } from "../common/ports.js";
import type { AuditTrail, ClientOwnerLookup, TokenAuthority, TokenCacheInvalidation } from "./ports.js";

export class TokenService {
  constructor(
    private readonly tokens: TokenAuthority,
    private readonly clients: ClientOwnerLookup,
    private readonly auditTrail: AuditTrail,
    private readonly tokenCache: TokenCacheInvalidation = noTokenCacheInvalidation,
  ) {}

  /** The token itself is never audited, only the outcome. */
  async introspect(token: string, scope: string | undefined, actor: Actor): Promise<IntrospectedOAuth2Token> {
    const result = await this.tokens.introspect(token, scope);
    await this.auditTrail.record(actor, {
      action: "token.introspected",
      targetType: "token",
      targetId: result.client_id ?? null,
      details: { active: result.active, clientId: result.client_id, tokenUse: result.token_use },
    });
    return result;
  }

  /** Only clients of Thermis applications. */
  async revokeClientTokens(clientId: string, actor: Actor): Promise<void> {
    const owner = await this.clients.findByClientId(clientId);
    if (!owner) throw AppError.notFound("OAuth client");
    await this.tokens.deleteClientTokens(clientId);
    await this.tokenCache.revokeClient(clientId);
    await this.auditTrail.record(actor, {
      action: "token.revoked",
      targetType: "application",
      targetId: owner.applicationId,
      targetName: owner.applicationName,
      details: { clientId, scope: "all access tokens of client" },
    });
  }
}
