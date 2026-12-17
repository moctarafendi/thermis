import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// DBA rule (dev, staging and production): Prisma migrations run only at the initial setup; every
// later schema change is applied by hand from prisma/manual/. A migration without its manual DDL
// would leave those environments without the table or column the code expects.
const prismaDir = join(import.meta.dirname, "..", "prisma");
/** Migrations up to here were part of the initial setup everywhere. */
const LAST_INITIAL_MIGRATION = "20261105140000_federated_profile_claims";

const migrations = readdirSync(join(prismaDir, "migrations"), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();
const manual = readdirSync(join(prismaDir, "manual"))
  .filter((f) => f.endsWith(".sql"))
  .map((f) => ({ file: f, sql: readFileSync(join(prismaDir, "manual", f), "utf8") }));

describe("manual DDL for DBA-managed environments", () => {
  it("knows the last migration of the initial setup", () => {
    expect(migrations).toContain(LAST_INITIAL_MIGRATION);
  });

  const later = migrations.filter((m) => m > LAST_INITIAL_MIGRATION);
  it.each(later)("%s has a file in prisma/manual that records it as applied", (migration) => {
    const match = manual.filter((m) => m.sql.includes(`migrate resolve --applied ${migration}`));
    expect(
      match.map((m) => m.file),
      `add prisma/manual/<date>_<name>.sql for ${migration}`,
    ).toHaveLength(1);
  });
});
