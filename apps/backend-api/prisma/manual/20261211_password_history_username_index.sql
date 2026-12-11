-- Manual DDL for environments that are already initialised (DBA rule: Prisma migrations run only
-- at the initial setup; later schema changes are applied by hand).
--
-- Same change as prisma/migrations/20261211090000_password_history_username_index/migration.sql:
--   * index on lower("username") of PasswordHistory: the history lookup during a password change
--     (WHERE lower("username") = lower($1)) no longer scans the whole table
--
-- Run against the `thermis` database (not thermis_hydra), as the schema owner. Idempotent.
-- CONCURRENTLY builds the index without blocking password changes; it cannot run inside a
-- transaction, so run this file as it is (psql -f ...), not wrapped in BEGIN/COMMIT.
-- If the build is interrupted, an INVALID index is left behind: drop it and run the file again.
--
-- If this environment also tracks Prisma migrations (_prisma_migrations exists), record the
-- migration as applied afterwards so `prisma migrate deploy` does not try to run it again:
--   npx prisma migrate resolve --applied 20261211090000_password_history_username_index

CREATE INDEX CONCURRENTLY IF NOT EXISTS "PasswordHistory_username_lower_idx"
    ON "PasswordHistory" (lower("username"));

-- Check (expect "Index Scan" or "Bitmap Index Scan" on PasswordHistory_username_lower_idx):
--   EXPLAIN SELECT * FROM "PasswordHistory" WHERE lower("username") = lower('someone@example.com');

-- Rollback (lookups fall back to a full table scan; nothing else changes):
--   DROP INDEX CONCURRENTLY IF EXISTS "PasswordHistory_username_lower_idx";
