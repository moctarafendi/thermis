// Contracts the security use cases depend on (≈ Thermis.Application/Security/Interfaces).
import type { FederatedIdentityView } from "../../domain/security/security.js";
import type { HydraDiscovery, IntrospectedOAuth2Token, OAuth2ConsentSession, PublicJwk } from "../../hydra/hydra-admin.js";

export type { AuditTrail, TokenCacheInvalidation } from "../common/ports.js";

/** Signing keys in Hydra. Implementations return public key parameters only. */
export interface SigningKeyStore {
  getKeySet(set: string): Promise<PublicJwk[]>;
  publicJwks(): Promise<PublicJwk[]>;
  discovery(): Promise<HydraDiscovery>;
  /** Hydra signs with the most recently created key of a set. */
  createKey(set: string, alg: string): Promise<PublicJwk[]>;
}

export interface TokenAuthority {
  introspect(token: string, scope?: string): Promise<IntrospectedOAuth2Token>;
  deleteClientTokens(clientId: string): Promise<void>;
}

export interface SessionAuthority {
  listConsentSessions(subject: string): Promise<OAuth2ConsentSession[]>;
  revokeConsentSessions(params: { subject?: string; client?: string; all?: boolean }): Promise<void>;
  revokeLoginSessions(params: { subject?: string }): Promise<void>;
}

export interface FederatedIdentityRepository {
  findById(id: string): Promise<FederatedIdentityView | null>;
  /**
   * Case-insensitive "contains" on e-mail or display name (or the exact id when `q` looks like
   * one); everything when `q` is empty. Most recent sign-in first.
   */
  search(q: string | undefined, limit: number): Promise<FederatedIdentityView[]>;
}

/** Which application owns a Hydra client. */
export interface ClientOwnerLookup {
  findByClientId(hydraClientId: string): Promise<{ applicationId: string; applicationName: string } | null>;
}
