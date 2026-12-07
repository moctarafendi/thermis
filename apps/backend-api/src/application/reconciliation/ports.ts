// Contracts the reconciliation use cases depend on (≈ Thermis.Application/Reconciliation/Interfaces).
import type { ApplicationData } from "@thermis/shared";
import type { Actor } from "../../context.js";
import type { AuditEntry } from "../../domain/audit/audit-entry.js";
import type { OAuth2Client } from "../../hydra/hydra-admin.js";

/** A Thermis OAuth client as stored in PostgreSQL. */
export interface StoredClient {
  /** Row id of the OAuthClient mirror. */
  id: string;
  hydraClientId: string;
  applicationId: string;
  applicationName: string;
  /** Hash of the client document Thermis last wrote; null when unknown. */
  configHash: string | null;
}

export type SyncStatus = "IN_SYNC" | "DRIFTED" | "MISSING_IN_HYDRA";

export interface ReconciliationRepository {
  listClients(): Promise<StoredClient[]>;
  isKnownClient(hydraClientId: string): Promise<boolean>;
  /** Records the outcome of the check on the client mirror (and the time of the check). */
  markSync(oauthClientId: string, status: SyncStatus, detail: string | null): Promise<void>;
  /** Applications still PROVISIONING whose last update is older than `before`. */
  findStaleProvisioning(before: Date): Promise<{ id: string; name: string }[]>;
  markFailed(applicationId: string, reason: string): Promise<void>;
  /** The `hydra` part of the newest configuration-history snapshot of an application. */
  lastWrittenClient(applicationId: string): Promise<Record<string, unknown> | undefined>;
  /** Newest first. */
  recentSnapshots(applicationId: string, take: number): Promise<{ version: number; snapshot: unknown }[]>;
  findApplication(applicationId: string): Promise<{ id: string; name: string; version: number; hydraClientId: string } | null>;
  /** Audit record outside any transaction. */
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}

/** The part of the Hydra admin API reconciliation needs. */
export interface HydraClientDirectory {
  listAllClients(): Promise<OAuth2Client[]>;
  getClient(id: string): Promise<OAuth2Client | null>;
  deleteClient(id: string): Promise<void>;
}

/** Re-applies a configuration through the normal update use case (Hydra + DB + history + audit). */
export interface ApplicationUpdater {
  update(id: string, data: ApplicationData, expectedVersion: number, actor: Actor): Promise<unknown>;
}
