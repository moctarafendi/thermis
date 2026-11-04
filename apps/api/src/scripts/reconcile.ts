/** CLI: detect drift between PostgreSQL and Hydra (report only). */
import { loadEnv } from "../config/env.js";
import { HydraAdmin } from "../hydra/hydra-admin.js";
import { createLogger } from "../lib/logger.js";
import { createPrisma } from "../lib/prisma.js";
import { ReconciliationService } from "../modules/reconciliation/reconciliation.service.js";
import { AesGcmVault } from "../security/vault.js";

const env = loadEnv();
const db = createPrisma(env.DATABASE_URL);
const ctx = { env, db, hydra: new HydraAdmin(env.HYDRA_ADMIN_URL, env.HYDRA_PUBLIC_URL), vault: new AesGcmVault(env.THERMIS_ENCRYPTION_KEYS), logger: createLogger("warn") };
try {
  const report = await new ReconciliationService(ctx).run({ type: "SYSTEM", id: null, email: "reconcile-cli" });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.drifted.length || report.missingInHydra.length || report.orphanedInHydra.length ? 2 : 0;
} finally {
  await db.$disconnect();
}
