// Reconciliation between PostgreSQL and Hydra (≈ Thermis.Domain/Reconciliation).
// Plain types and pure rules: no database, Hydra SDK or logging.
import { AppError } from "../../lib/errors.js";

export interface ReconciliationReport {
  checkedAt: string;
  inSync: number;
  drifted: { applicationId: string; name: string; clientId: string; fields: string[] }[];
  missingInHydra: { applicationId: string; name: string; clientId: string }[];
  orphanedInHydra: { clientId: string; clientName: string; applicationId: string | null }[];
  unmanagedInHydra: { clientId: string; clientName: string }[];
  staleProvisioning: { applicationId: string; name: string }[];
}

export function emptyReport(now: Date): ReconciliationReport {
  return { checkedAt: now.toISOString(), inSync: 0, drifted: [], missingInHydra: [], orphanedInHydra: [], unmanagedInHydra: [], staleProvisioning: [] };
}

/** What Thermis writes into `metadata.thermis` of every client it creates. */
export interface ManagedClientMetadata {
  managed?: boolean;
  applicationId?: string;
}

/** An application still PROVISIONING after this long is marked FAILED (the saga died half-way). */
export const STALE_PROVISIONING_MS = 10 * 60_000;
export const STALE_PROVISIONING_REASON = "Provisioning did not complete; re-save to retry";
export const MISSING_IN_HYDRA_DETAIL = "Client not found in Hydra";

export function driftDetail(fields: string[]): string {
  return `Changed outside Thermis: ${fields.join(", ") || "unknown fields"}`;
}

/**
 * Top-level fields of the client document that differ from what Thermis last wrote. Empty when
 * there is no recorded document to compare with.
 */
export function driftedFields(expected: Record<string, unknown> | undefined, actual: Record<string, unknown>): string[] {
  if (!expected) return [];
  return Object.keys(expected).filter((k) => JSON.stringify(expected[k]) !== JSON.stringify(actual[k]));
}

/** Only clients Thermis created, and that no application owns any more, may be removed here. */
export function assertCanDeleteOrphan(knownToThermis: boolean, exists: boolean, meta: ManagedClientMetadata | undefined): void {
  if (knownToThermis) throw AppError.conflict("Client is not orphaned");
  if (!exists) throw AppError.notFound("OAuth client");
  if (!meta?.managed) throw AppError.conflict("Only clients created by Thermis can be removed here");
}

/** Recreating a client would issue a new client_id; that is a registration, not a repair. */
export const clientMissingError = () =>
  AppError.conflict("The client is missing in Hydra. Delete and re-register the application, or restore Hydra from backup.");
export const nothingToRestoreError = () => AppError.conflict("No restorable configuration found in history");
