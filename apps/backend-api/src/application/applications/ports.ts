// Contracts the application use cases depend on (≈ IApplicationRepository, IUnitOfWork, ... in .NET).
// Implementations live in src/infrastructure and are wired in src/composition-root.ts.
// Use cases never import Prisma, fetch or the Hydra SDK directly: only these interfaces.
import type {
  APPLICATION_PROFILES,
  ApplicationData,
  ApplicationStatus,
  ApplicationType,
  AuditLogDto,
  AuthEventDto,
  OidcEndpoints,
  applicationListQuerySchema,
} from "@thermis/shared";
import type { z } from "zod";
import type { Actor } from "../../context.js";
import type { Application, ApplicationListItem, CatalogReferences, ResolvedReferences } from "../../domain/applications/application.js";
import type { CredentialDescriptor } from "../../domain/applications/application.rules.js";
import type { JsonPatch, OAuth2Client, OAuth2ClientTokenLifespans } from "../../hydra/hydra-admin.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { SamlServiceProvider } from "../../domain/applications/application.js";
import type { ConfigurationHistoryEntry } from "../common/ports.js";

export type ApplicationListQuery = z.output<typeof applicationListQuerySchema>;

/** Application columns written on create/update. */
export interface ApplicationColumns {
  name: string;
  description: string | null;
  type: ApplicationType;
  owner: string;
  businessDomain: string;
  environment: ApplicationData["general"]["environment"];
  logoUrl: string | null;
  requirePkce: boolean;
  tokenPolicyId: string;
  accessTokenTtl: number | null;
  idTokenTtl: number | null;
  refreshTokenTtl: number | null;
  issueRefreshToken: boolean | null;
}

/** Local copy of the Hydra client settings, written after every successful Hydra call. */
export interface OAuthClientMirror {
  clientType: (typeof APPLICATION_PROFILES)[ApplicationType]["clientType"];
  tokenEndpointAuthMethod: string;
  grantTypes: string[];
  responseTypes: string[];
  accessTokenStrategy: string;
  skipConsent: boolean;
  configHash: string;
  syncStatus: "IN_SYNC";
  syncDetail: null;
  lastSyncedAt: Date;
}

export interface ClientUris {
  redirectUris: string[];
  postLogoutRedirectUris: string[];
}

export type { ConfigurationHistoryEntry };

type WithDate<T extends { createdAt: string }> = Omit<T, "createdAt"> & { createdAt: Date };

/** Audit rows and AuthEvent rows; the repository may return more columns than the DTOs list. */
export interface ApplicationActivity {
  audit: WithDate<AuditLogDto>[];
  authentication: WithDate<AuthEventDto>[];
}

/** Reads applications and runs write transactions. */
export interface ApplicationRepository {
  list(query: ApplicationListQuery): Promise<{ total: number; rows: ApplicationListItem[] }>;
  findById(id: string): Promise<Application | null>;
  /** Newest first, at most 100 entries. */
  findHistory(applicationId: string): Promise<ConfigurationHistoryEntry[]>;
  /** Newest first, at most 100 entries of each kind. */
  findActivity(applicationId: string, hydraClientId: string | null): Promise<ApplicationActivity>;
  findCatalogReferences(data: ApplicationData): Promise<CatalogReferences>;
  findPermissions(ids: string[]): Promise<{ id: string; name: string }[]>;
  /** The application that registered this SAML entityID, if any. */
  findSamlEntityOwner(entityId: string): Promise<{ applicationId: string; name: string } | null>;
  /** Active SAML applications with their Hydra client, for the SAML bridge. */
  listActiveSamlServiceProviders(): Promise<{ id: string; name: string; hydraClientId: string; saml: SamlServiceProvider }[]>;
  /** Outside any transaction: marks a registration that could not be completed. */
  markFailed(applicationId: string, reason: string): Promise<void>;
  /** Runs `work` in one database transaction; everything is rolled back if it throws. */
  inTransaction<T>(work: (uow: ApplicationUnitOfWork) => Promise<T>): Promise<T>;
}

/** Writes available inside a transaction (≈ IUnitOfWork). */
export interface ApplicationUnitOfWork {
  createApplication(columns: ApplicationColumns & { status: ApplicationStatus; createdById: string | null }): Promise<{ id: string }>;
  /** Optimistic locking: updates and increments the version only if it still equals `expectedVersion`. */
  updateApplicationIfVersion(
    id: string,
    expectedVersion: number,
    columns: ApplicationColumns & { status?: ApplicationStatus },
  ): Promise<boolean>;
  setStatus(
    id: string,
    change: { status: ApplicationStatus; statusReason: string | null; disabledAt?: Date | null },
    options?: { incrementVersion?: boolean },
  ): Promise<void>;
  /** Replaces scope, audience, identity provider and claim assignments, and the SAML settings. */
  replaceAssignments(applicationId: string, data: ApplicationData, refs: ResolvedReferences): Promise<void>;
  createOAuthClient(applicationId: string, hydraClientId: string, mirror: OAuthClientMirror, uris: ClientUris): Promise<{ id: string }>;
  /** Updates the mirror and replaces the redirect URIs. */
  updateOAuthClient(oauthClientId: string, mirror: OAuthClientMirror, uris: ClientUris): Promise<void>;
  supersedeActiveCredentials(oauthClientId: string): Promise<void>;
  addCredential(oauthClientId: string, credential: CredentialDescriptor, createdById: string | null): Promise<void>;
  replacePermissions(applicationId: string, permissionIds: string[]): Promise<void>;
  deleteApplication(id: string): Promise<void>;
  recordHistory(actor: Actor, applicationId: string, snapshot: unknown, changeSummary: string): Promise<void>;
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}

/** OAuth client operations of the authorization server (Ory Hydra admin API). */
export interface OAuthClientRegistry {
  createClient(client: OAuth2Client): Promise<OAuth2Client>;
  getClient(id: string): Promise<OAuth2Client | null>;
  replaceClient(id: string, client: OAuth2Client): Promise<OAuth2Client>;
  patchClient(id: string, ops: JsonPatch[]): Promise<OAuth2Client>;
  setLifespans(id: string, lifespans: OAuth2ClientTokenLifespans): Promise<OAuth2Client>;
  deleteClient(id: string): Promise<void>;
  deleteClientTokens(clientId: string): Promise<void>;
  revokeConsentSessions(params: { subject?: string; client?: string; all?: boolean }): Promise<void>;
}

/** The OIDC endpoints that client applications should use. */
export interface OidcEndpointsProvider {
  endpoints(): Promise<OidcEndpoints>;
}

export type { AuditTrail, ErrorLogger } from "../common/ports.js";
