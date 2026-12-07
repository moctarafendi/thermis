import type { HistoryStore } from "../../application/password-history/ports.js";
import type { HistoryRow } from "../../domain/password-history/password-history.js";
import type { Db } from "../../lib/prisma.js";

/**
 * PostgreSQL storage for the password history. Each call runs in one transaction that first takes
 * a transaction-scoped advisory lock on the lower-cased username, so two concurrent changes for the
 * same user are serialised (check, insert and trim cannot interleave).
 */
export function prismaHistoryStore(db: Db): HistoryStore {
  return {
    withUsernameLock: (username, fn) =>
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(lower(${username})))`;
        return fn({
          listNewestFirst: (name) =>
            tx.$queryRaw<HistoryRow[]>`
              SELECT "id", "username", "password", "createdDate", "expiredDate"
              FROM "PasswordHistory"
              WHERE lower("username") = lower(${name})
              ORDER BY "createdDate" DESC NULLS LAST, "id" DESC`,
          insert: (row) => tx.passwordHistory.create({ data: row }),
          deleteByIds: async (ids) => {
            if (ids.length) await tx.passwordHistory.deleteMany({ where: { id: { in: ids } } });
          },
        });
      }),
  };
}
