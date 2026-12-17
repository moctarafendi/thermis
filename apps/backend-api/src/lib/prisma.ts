import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";

export type Db = PrismaClient;
export type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

export interface PoolOptions {
  /** Connections per process (DATABASE_POOL_MAX). Total = poolMax x instances; keep it under Postgres max_connections. */
  poolMax?: number;
  /**
   * Longest wait for a connection, either from a full pool or a new one to Postgres
   * (DATABASE_CONNECT_TIMEOUT_MS). pg's own default is 0 = wait forever, so one slow database
   * would leave every request (and /health/ready) hanging instead of failing.
   */
  connectTimeoutMs?: number;
  /** Server-side limit per statement (DATABASE_STATEMENT_TIMEOUT_MS). Unset = Postgres default (none). */
  statementTimeoutMs?: number;
}

/** The pg pool settings handed to the Prisma adapter. */
export interface PoolSettings {
  connectionString: string;
  max: number;
  connectionTimeoutMillis: number;
  statement_timeout?: number;
}

export function poolConfig(
  databaseUrl: string,
  { poolMax = 10, connectTimeoutMs = 5_000, statementTimeoutMs }: PoolOptions = {},
): PoolSettings {
  return {
    connectionString: databaseUrl,
    max: poolMax,
    connectionTimeoutMillis: connectTimeoutMs,
    ...(statementTimeoutMs ? { statement_timeout: statementTimeoutMs } : {}),
  };
}

export function createPrisma(databaseUrl: string, options: PoolOptions = {}): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg(poolConfig(databaseUrl, options)) });
}

export * from "../generated/prisma/client.js";
