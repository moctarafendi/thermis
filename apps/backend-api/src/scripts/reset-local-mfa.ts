/** CLI: clear the TOTP second factor of a local account (lost device and recovery codes). Usage: reset-local-mfa <email> */
import { SYSTEM_ACTOR } from "../context.js";
import { loadEnv } from "../config/env.js";
import { createLocalMfaService } from "../composition-root.js";
import { HydraAdmin } from "../hydra/hydra-admin.js";
import { AppError } from "../lib/errors.js";
import { createLogger } from "../lib/logger.js";
import { createPrisma } from "../lib/prisma.js";
import { AesGcmVault } from "../security/vault.js";

const email = process.argv[2]?.trim();
if (!email) {
  console.error("Usage: reset-local-mfa <email>");
  process.exit(1);
}

const env = loadEnv();
const db = createPrisma(env.DATABASE_URL);
const ctx = {
  env,
  db,
  hydra: new HydraAdmin(env.HYDRA_ADMIN_URL, env.HYDRA_PUBLIC_URL),
  vault: new AesGcmVault(env.THERMIS_ENCRYPTION_KEYS),
  logger: createLogger("warn"),
};
try {
  await createLocalMfaService(ctx).resetByEmail(email, SYSTEM_ACTOR);
  console.log(`MFA reset for ${email}`);
} catch (err) {
  if (err instanceof AppError && err.status === 404) {
    console.error(`No local account with e-mail ${email}`);
    process.exitCode = 1;
  } else throw err;
} finally {
  await db.$disconnect();
}
