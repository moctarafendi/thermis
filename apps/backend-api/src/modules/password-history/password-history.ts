import { aspNetHashPassword, aspNetVerifyHashedPassword } from "../../security/aspnet-crypto.js";

/**
 * Port of the Duende `PasswordHistoryController.Create` logic (POST /api/PasswordHistory), which
 * Azure AD B2C calls before it accepts a new password. Behaviour is kept identical on purpose,
 * including two quirks of the original:
 *
 *  - Duende meant to ban "sunter" and "astra" as well, but `bannedword.Append(...)` discarded its
 *    result, so only the parts of the username are checked. Replicated (decision 2026-12-03).
 *  - The success response returns the stored row, including the password hash (decision 2026-12-03).
 *
 * Deliberate differences: missing/oversized fields are a 400 instead of a .NET exception (500),
 * every step runs in one transaction under a per-username lock, and the password is never logged
 * (Duende logged its first 8 characters at Debug level).
 */

export interface PasswordHistoryConfig {
  /** Duende `SecretKey`: the caller's ApiKey must be a Crypto hash of this value. */
  apiSecret: string | undefined;
  /** Duende `Salted`: appended to the password before hashing. */
  pepper: string;
  /** Duende `PasswordHistoryLimit`. */
  limit: number;
}

export interface HistoryRow {
  id: number;
  username: string;
  password: string;
  createdDate: Date | null;
  expiredDate: Date | null;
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

export const MAX_USERNAME_LENGTH = 200; // column size
export const MAX_PASSWORD_LENGTH = 1024; // bounds hashing work; B2C passwords are far shorter

export type PasswordHistoryOutcome =
  | { outcome: "unauthorized" }
  | { outcome: "invalid"; userMessage: string }
  | { outcome: "rejected"; code: "PASSWORD_CONTAINS_USERNAME" | "PASSWORD_SAME_AS_HISTORY"; userMessage: string }
  | { outcome: "ok"; row: HistoryRow };

/** Duende: lower-cased parts of the local part (split at "."), without '-' and digits. */
export function usernameParts(username: string): string[] {
  const local = username.split("@")[0] ?? "";
  return local.split(".").map((part) => [...part.toLowerCase()].filter((c) => c !== "-" && (c < "0" || c > "9")).join(""));
}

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

export async function recordPasswordChange(
  store: HistoryStore,
  config: PasswordHistoryConfig,
  input: { username: unknown; password: unknown; apiKey: unknown },
  now: () => Date = () => new Date(),
): Promise<PasswordHistoryOutcome> {
  // 1. API key (Duende: Crypto.VerifyHashedPassword(request.ApiKey, SecretKey)).
  if (!config.apiSecret || !(await aspNetVerifyHashedPassword(input.apiKey, config.apiSecret))) return { outcome: "unauthorized" };

  const { username, password } = input;
  if (typeof username !== "string" || typeof password !== "string") return { outcome: "invalid", userMessage: "username and password are required" };
  if (username.length > MAX_USERNAME_LENGTH || password.length > MAX_PASSWORD_LENGTH) return { outcome: "invalid", userMessage: "username or password is too long" };

  // 2. The password must not contain a part of the username.
  if (passwordContainsUsername(username, password)) {
    return { outcome: "rejected", code: "PASSWORD_CONTAINS_USERNAME", userMessage: "password can't contains username" };
  }

  const limit = config.limit;
  return store.withUsernameLock(username, async (tx) => {
    // 3. Not one of the latest `limit` passwords.
    const history = await tx.listNewestFirst(username);
    for (const row of history.slice(0, limit)) {
      if (await aspNetVerifyHashedPassword(row.password, password + config.pepper)) {
        return { outcome: "rejected", code: "PASSWORD_SAME_AS_HISTORY", userMessage: `password can't be same from ${limit} previous one` } as const;
      }
    }

    // 4. Store the new hash, then keep the newest `limit` rows (Duende removed history[limit-1..]).
    const created = now();
    const row = await tx.insert({
      username,
      password: await aspNetHashPassword(password + config.pepper),
      createdDate: created,
      expiredDate: addMonthsLikeDotnet(created, 2),
    });
    if (history.length >= limit) await tx.deleteByIds(history.slice(limit - 1).map((h) => h.id));
    return { outcome: "ok", row } as const;
  });
}
