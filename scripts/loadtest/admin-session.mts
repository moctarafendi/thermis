// Membuat session admin (SUPER_ADMIN) langsung di DB untuk load test API admin, lalu mencetak
// cookie + CSRF token sebagai JSON. Hanya untuk DB lokal/staging.
//
//   cd apps/backend-api
//   npx tsx --env-file=.env ../../scripts/loadtest/admin-session.mts > ../../scripts/loadtest/results/admin-session.json
import { loadEnv } from "../../apps/backend-api/src/config/env.js";
import { csrfTokenFor, newSessionToken, sha256 } from "../../apps/backend-api/src/http/middleware.js";
import { createPrisma } from "../../apps/backend-api/src/lib/prisma.js";

const EMAIL = process.env.LOADTEST_ADMIN_EMAIL ?? "loadtest-admin@thermis.test";

const env = loadEnv();
const db = createPrisma(env.DATABASE_URL);
try {
  const role = await db.role.findUniqueOrThrow({ where: { key: "SUPER_ADMIN" } });
  const admin = await db.administrator.upsert({
    where: { email: EMAIL },
    create: {
      email: EMAIL,
      displayName: "Load test",
      status: "ACTIVE",
      subject: `loadtest-${EMAIL}`,
      roles: { create: { roleId: role.id } },
    },
    update: { status: "ACTIVE" },
  });
  const token = newSessionToken();
  await db.adminSession.create({
    data: { tokenHash: sha256(token), administratorId: admin.id, expiresAt: new Date(Date.now() + 8 * 3600_000) },
  });
  process.stdout.write(
    JSON.stringify({ cookieName: env.SESSION_COOKIE_NAME, token, csrf: csrfTokenFor(token), origin: env.PORTAL_ORIGIN }),
  );
} finally {
  await db.$disconnect();
}
