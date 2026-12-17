import { existsSync } from "node:fs";
import supertest from "supertest";
import type { Express } from "express";
import { createApiApp, createInternalApp } from "../../src/app.js";
import { loadEnv } from "../../src/config/env.js";
import type { AppContext } from "../../src/context.js";
import { csrfTokenFor, newSessionToken, sha256 } from "../../src/http/middleware.js";
import { HydraAdmin } from "../../src/hydra/hydra-admin.js";
import { createLogger } from "../../src/lib/logger.js";
import { createPrisma } from "../../src/lib/prisma.js";
import { AesGcmVault } from "../../src/security/vault.js";

/**
 * Integration tests run against the real local stack (PostgreSQL + Hydra).
 * Enable with RUN_INTEGRATION=1 after `scripts/setup-local.sh`, seeding and starting Hydra.
 */
export const integrationEnabled = process.env.RUN_INTEGRATION === "1";

export async function createHarness() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  // The password-history endpoint rejects every call without a secret; tests only need some value.
  process.env.PASSWORD_HISTORY_API_SECRET ||= "integration-test-only-secret";
  // SAML applications need the SAML bridge's addresses (the bridge itself is not called by the API).
  process.env.SAML_BRIDGE_PUBLIC_URL ||= "http://localhost:4444";
  process.env.SAML_BRIDGE_JWKS_URI ||= "http://127.0.0.1:4600/saml/jwks";
  const env = loadEnv();
  const ctx: AppContext = {
    env,
    db: createPrisma(env.DATABASE_URL),
    hydra: new HydraAdmin(env.HYDRA_ADMIN_URL, env.HYDRA_PUBLIC_URL),
    vault: new AesGcmVault(env.THERMIS_ENCRYPTION_KEYS),
    logger: createLogger("silent"),
  };
  const app: Express = createApiApp(ctx);
  const internal: Express = createInternalApp(ctx);
  await ensureTestCatalog(ctx);

  /** `target`: another app built from this harness (e.g. with a stubbed dependency); default the real one. */
  async function sessionFor(roleKey: string, email: string, target: Express = app) {
    const role = await ctx.db.role.findUniqueOrThrow({ where: { key: roleKey } });
    const admin = await ctx.db.administrator.upsert({
      where: { email },
      create: { email, displayName: email, status: "ACTIVE", subject: `test-${email}`, roles: { create: { roleId: role.id } } },
      update: { status: "ACTIVE" },
    });
    const token = newSessionToken();
    await ctx.db.adminSession.create({
      data: { tokenHash: sha256(token), administratorId: admin.id, expiresAt: new Date(Date.now() + 3600_000) },
    });
    const cookie = `${env.SESSION_COOKIE_NAME}=${token}`;
    const csrf = csrfTokenFor(token);
    const agent = supertest(target);
    return {
      admin,
      get: (url: string) => agent.get(url).set("cookie", cookie),
      post: (url: string, body?: object) =>
        agent
          .post(url)
          .set("cookie", cookie)
          .set("x-csrf-token", csrf)
          .set("origin", env.PORTAL_ORIGIN)
          .send(body ?? {}),
      put: (url: string, body: object) =>
        agent.put(url).set("cookie", cookie).set("x-csrf-token", csrf).set("origin", env.PORTAL_ORIGIN).send(body),
      del: (url: string) => agent.delete(url).set("cookie", cookie).set("x-csrf-token", csrf).set("origin", env.PORTAL_ORIGIN),
      rawPost: (url: string, body: object, headers: Record<string, string>) => {
        let r = agent.post(url).set("cookie", cookie);
        for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
        return r.send(body);
      },
    };
  }

  return { ctx, app, internal, env, sessionFor, close: () => ctx.db.$disconnect() };
}

/**
 * The API resource the tests request tokens for (the seed creates no sample resources). Idempotent;
 * left in the local database like the other test fixtures.
 */
async function ensureTestCatalog({ db }: AppContext) {
  const res = await db.apiResource.upsert({
    where: { audience: "https://api.thermis.local/customer" },
    create: { name: "Customer API", audience: "https://api.thermis.local/customer", description: "Integration-test resource" },
    update: {},
  });
  for (const [name, displayName] of [
    ["customer.read", "Read customer data"],
    ["customer.write", "Modify customer data"],
  ] as const) {
    await db.scope.upsert({ where: { name }, create: { name, displayName, kind: "RESOURCE", apiResourceId: res.id }, update: {} });
  }
  for (const name of ["customer:export", "customer:merge"]) {
    await db.resourcePermission.upsert({
      where: { apiResourceId_name: { apiResourceId: res.id, name } },
      create: { apiResourceId: res.id, name },
      update: {},
    });
  }
}
