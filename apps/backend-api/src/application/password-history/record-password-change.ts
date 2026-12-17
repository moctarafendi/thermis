import {
  addMonthsLikeDotnet,
  MAX_PASSWORD_LENGTH,
  MAX_USERNAME_LENGTH,
  passwordContainsUsername,
  rowsToTrim,
  type HistoryRow,
} from "../../domain/password-history/password-history.js";
import { aspNetHashPassword, aspNetVerifyHashedPassword } from "../../security/aspnet-crypto.js";
import type { HistoryStore, PasswordHistoryConfig } from "./ports.js";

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
 *
 * The hashing is the ASP.NET Identity V2 format (security/aspnet-crypto.ts), byte-compatible with
 * hashes Duende wrote, so it is part of the rule rather than a swappable dependency.
 */

export type { HistoryRow } from "../../domain/password-history/password-history.js";
export type { HistoryStore, HistoryTx, PasswordHistoryConfig } from "./ports.js";

export type PasswordHistoryOutcome =
  | { outcome: "unauthorized" }
  | { outcome: "invalid"; userMessage: string }
  | { outcome: "rejected"; code: "PASSWORD_CONTAINS_USERNAME" | "PASSWORD_SAME_AS_HISTORY"; userMessage: string }
  | { outcome: "ok"; row: HistoryRow };

export async function recordPasswordChange(
  store: HistoryStore,
  config: PasswordHistoryConfig,
  input: { username: unknown; password: unknown; apiKey: unknown },
  now: () => Date = () => new Date(),
): Promise<PasswordHistoryOutcome> {
  // 1. API key (Duende: Crypto.VerifyHashedPassword(request.ApiKey, SecretKey)).
  if (!config.apiSecret || !(await aspNetVerifyHashedPassword(input.apiKey, config.apiSecret))) return { outcome: "unauthorized" };

  const { username, password } = input;
  if (typeof username !== "string" || typeof password !== "string")
    return { outcome: "invalid", userMessage: "username and password are required" };
  if (username.length > MAX_USERNAME_LENGTH || password.length > MAX_PASSWORD_LENGTH)
    return { outcome: "invalid", userMessage: "username or password is too long" };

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
        return {
          outcome: "rejected",
          code: "PASSWORD_SAME_AS_HISTORY",
          userMessage: `password can't be same from ${limit} previous one`,
        } as const;
      }
    }

    // 4. Store the new hash, then keep the newest `limit` rows.
    const created = now();
    const row = await tx.insert({
      username,
      password: await aspNetHashPassword(password + config.pepper),
      createdDate: created,
      expiredDate: addMonthsLikeDotnet(created, config.validMonths),
    });
    const trim = rowsToTrim(history, limit);
    if (trim.length) await tx.deleteByIds(trim);
    return { outcome: "ok", row } as const;
  });
}
