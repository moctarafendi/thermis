-- Expression index for the case-insensitive username lookups of the password history
-- (WHERE lower("username") = lower($1)). Prisma cannot declare expression indexes in schema.prisma;
-- see the note on the PasswordHistory model. Manual DDL for DBA-managed environments:
-- prisma/manual/20261211_password_history_username_index.sql

-- CreateIndex
CREATE INDEX "PasswordHistory_username_lower_idx" ON "PasswordHistory" (lower("username"));
