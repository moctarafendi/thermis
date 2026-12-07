import { describe, expect, it } from "vitest";
import { createLogger } from "../src/lib/logger.js";
import { Prisma, type Db } from "../src/lib/prisma.js";
import { TokenIssuanceBuffer } from "../src/infrastructure/persistence/token-issuance-buffer.js";

interface Call {
  sql: string;
  values: unknown[];
}

function fakeDb(fail = () => false) {
  const calls: Call[] = [];
  const db = {
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (fail()) throw new Error("db down");
      const query = Prisma.sql(strings, ...values);
      calls.push({ sql: query.sql, values: query.values });
      return 1;
    },
  } as unknown as Db;
  return { db, calls };
}

const at = new Date("2026-12-06T10:42:13Z");

describe("TokenIssuanceBuffer", () => {
  it("sums tokens per client, grant and hour into one multi-row UPSERT", async () => {
    const { db, calls } = fakeDb();
    const buf = new TokenIssuanceBuffer(db, createLogger("silent"));
    for (let i = 0; i < 100; i++) buf.record("app-a", "client_credentials", false, at);
    buf.record("app-a", "client_credentials", true, at);
    buf.record("app-b", "authorization_code", false, at);
    await buf.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toMatch(/ON CONFLICT/);
    const hour = new Date("2026-12-06T10:00:00Z");
    expect(calls[0]!.values).toEqual(["app-a", "client_credentials", hour, 100, 1, "app-b", "authorization_code", hour, 1, 0]);
  });

  it("writes nothing when nothing was recorded, and does not write the same counts twice", async () => {
    const { db, calls } = fakeDb();
    const buf = new TokenIssuanceBuffer(db, createLogger("silent"));
    await buf.flush();
    buf.record("app-a", "client_credentials", false, at);
    await buf.flush();
    await buf.flush();
    expect(calls).toHaveLength(1);
  });

  it("keeps the counts when the database is unreachable and writes them on the next flush", async () => {
    let down = true;
    const { db, calls } = fakeDb(() => down);
    const buf = new TokenIssuanceBuffer(db, createLogger("silent"));
    buf.record("app-a", "client_credentials", false, at);
    await buf.flush();
    expect(calls).toHaveLength(0);

    buf.record("app-a", "client_credentials", false, at);
    down = false;
    await buf.stop();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.values.slice(3, 5)).toEqual([2, 0]);
  });
});
