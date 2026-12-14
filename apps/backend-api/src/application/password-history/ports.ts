// Contracts the password-history use case depends on (≈ Thermis.Application/PasswordHistory/Interfaces).
import type { HistoryRow } from "../../domain/password-history/password-history.js";

export interface PasswordHistoryConfig {
  /** Duende `SecretKey`: the caller's ApiKey must be a Crypto hash of this value. */
  apiSecret: string | undefined;
  /** Duende `Salted`: appended to the password before hashing. */
  pepper: string;
  /** Duende `PasswordHistoryLimit`. */
  limit: number;
  /** Months until a recorded password's `expiredDate` (PASSWORD_HISTORY_VALID_MONTHS; Duende: 2). */
  validMonths: number;
}

/** Storage operations, all executed inside one transaction that holds a lock on the username. */
export interface HistoryTx {
  /** Rows of this username (case-insensitive), newest first (createdDate DESC NULLS LAST, id DESC). */
  listNewestFirst(username: string): Promise<HistoryRow[]>;
  insert(row: Omit<HistoryRow, "id">): Promise<HistoryRow>;
  deleteByIds(ids: number[]): Promise<void>;
}

export interface HistoryStore {
  withUsernameLock<T>(username: string, fn: (tx: HistoryTx) => Promise<T>): Promise<T>;
}
