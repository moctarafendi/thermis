import type { Logger } from "pino";
import type { Env } from "./config/env.js";
import type { HydraAdmin } from "./hydra/hydra-admin.js";
import type { TokenIssuanceBuffer } from "./infrastructure/persistence/token-issuance-buffer.js";
import type { Db } from "./lib/prisma.js";
import type { SecretVault } from "./security/vault.js";

/** Explicit dependency container passed to every module (no hidden singletons). */
export interface AppContext {
  env: Env;
  db: Db;
  hydra: HydraAdmin;
  vault: SecretVault;
  logger: Logger;
  /** Batched token issuance statistics; the server flushes it on shutdown. Created by the internal router when absent. */
  tokenStats?: TokenIssuanceBuffer;
}

/** The authenticated administrator attached to a request. */
export interface Actor {
  type: "ADMIN" | "SYSTEM" | "SERVICE";
  id: string | null;
  email: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

export const SYSTEM_ACTOR: Actor = { type: "SYSTEM", id: null, email: "system" };
