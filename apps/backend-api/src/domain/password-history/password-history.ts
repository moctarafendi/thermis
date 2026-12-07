// Password history rules (≈ Thermis.Domain/PasswordHistory), ported from Duende
// `PasswordHistoryController`. Pure functions: no database, hashing or clock access.

export interface HistoryRow {
  id: number;
  username: string;
  /** ASP.NET Identity V2 hash of password + pepper. */
  password: string;
  createdDate: Date | null;
  expiredDate: Date | null;
}

export const MAX_USERNAME_LENGTH = 200; // column size
export const MAX_PASSWORD_LENGTH = 1024; // bounds hashing work; B2C passwords are far shorter
/** A recorded password "expires" this many months after it was set (Duende parity). */
export const PASSWORD_VALID_MONTHS = 2;

/** Duende: lower-cased parts of the local part (split at "."), without '-' and digits. */
export function usernameParts(username: string): string[] {
  const local = username.split("@")[0] ?? "";
  return local.split(".").map((part) => [...part.toLowerCase()].filter((c) => c !== "-" && (c < "0" || c > "9")).join(""));
}

/**
 * True when the password contains a part of the username (case-insensitive).
 * Duende meant to ban "sunter" and "astra" as well, but `bannedword.Append(...)` discarded its
 * result, so only the parts of the username are checked. Replicated (decision 2026-12-03).
 */
export function passwordContainsUsername(username: string, password: string): boolean {
  const lower = password.toLowerCase();
  return usernameParts(username).some((part) => part !== "" && lower.includes(part));
}

/** .NET `DateTime.AddMonths`: same local time of day, day clamped to the end of the target month. */
export function addMonthsLikeDotnet(date: Date, months: number): Date {
  const out = new Date(date.getTime());
  const day = out.getDate();
  out.setDate(1);
  out.setMonth(out.getMonth() + months);
  const lastDay = new Date(out.getFullYear(), out.getMonth() + 1, 0).getDate();
  out.setDate(Math.min(day, lastDay));
  return out;
}

/**
 * Rows to delete after inserting a new one so that the newest `limit` remain.
 * `history` is newest first and does not include the new row (Duende removed history[limit-1..]).
 */
export function rowsToTrim(history: HistoryRow[], limit: number): number[] {
  return history.length >= limit ? history.slice(limit - 1).map((h) => h.id) : [];
}
