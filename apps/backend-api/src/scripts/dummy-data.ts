/**
 * DEVELOPMENT ONLY. Dummy data for trying the e-mail-first sign-in end to end without Azure:
 *
 *   - two Generic OIDC providers that both point at the local mock IdP (tools/mock-idp), which
 *     holds the dummy users in tools/mock-idp/users.json:
 *       maya-workforce    stands in for Azure AD       (domain maya.co.id)
 *       external-accounts stands in for Azure AD B2C   (domain gmail.com)
 *   - the e-mail domains that route to them (home-realm discovery)
 *   - two SPA applications, "App A" and "App B", with both providers assigned
 *
 * Idempotent. Run with `yarn workspace @thermis/api seed:dummy` (needs `seed` to have run once and
 * the mock IdP to be running for provider metadata discovery).
 */
import { applicationInputSchema, identityProviderInputSchema, type ApplicationData, type IdentityProviderData } from "@thermis/shared";
import { loadEnv } from "../config/env.js";
import { SYSTEM_ACTOR } from "../context.js";
import { HydraAdmin } from "../hydra/hydra-admin.js";
import { createLogger } from "../lib/logger.js";
import { createPrisma } from "../lib/prisma.js";
import { createApplicationServices, createIdentityProviderServices } from "../composition-root.js";
import { AesGcmVault } from "../security/vault.js";

const env = loadEnv();
if (env.NODE_ENV === "production") throw new Error("dummy-data is for development only");
const db = createPrisma(env.DATABASE_URL);
const ctx = {
  env,
  db,
  hydra: new HydraAdmin(env.HYDRA_ADMIN_URL, env.HYDRA_PUBLIC_URL),
  vault: new AesGcmVault(env.THERMIS_ENCRYPTION_KEYS),
  logger: createLogger("warn"),
};
const log = (...a: unknown[]) => console.log("[dummy]", ...a);

const mockSecret = process.env.MOCK_IDP_CLIENT_SECRET;
const mockIssuer = process.env.MOCK_IDP_ISSUER ?? "http://localhost:5556";
if (!mockSecret) throw new Error("MOCK_IDP_CLIENT_SECRET is required (it is in ory/.env.local-mock-idp)");

const PROVIDERS = [
  {
    slug: "maya-workforce",
    name: "Maya Workforce (mock Azure AD)",
    label: "Sign in with Maya",
    domain: "maya.co.id",
    groupLabel: "MAYA-STAFF",
    trustEmail: true,
  },
  {
    slug: "external-accounts",
    name: "External Accounts (mock Azure AD B2C)",
    label: "Sign in (external)",
    domain: "gmail.com",
    groupLabel: "EXTERNAL",
    trustEmail: true,
  },
];

async function providers(): Promise<Record<string, string>> {
  const { commands: svc } = createIdentityProviderServices(ctx);
  const ids: Record<string, string> = {};
  for (const p of PROVIDERS) {
    const input = {
      type: "GENERIC_OIDC",
      slug: p.slug,
      name: p.name,
      loginButtonLabel: p.label,
      status: "ACTIVE",
      trustEmail: p.trustEmail,
      mode: "discovery",
      issuer: mockIssuer,
      discoveryUrl: `${mockIssuer}/.well-known/openid-configuration`,
      clientId: "thermis-federation",
      clientSecret: mockSecret,
      tokenEndpointAuthMethod: "client_secret_post",
      usePkce: true,
      scopes: ["openid", "profile", "email", "groups", "roles"],
    };
    const parsed = identityProviderInputSchema.safeParse(input);
    if (!parsed.success)
      throw new Error(`provider ${p.slug} invalid:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
    const data = parsed.data as IdentityProviderData;
    const existing = await db.identityProvider.findUnique({ where: { slug: p.slug }, select: { id: true, version: true } });
    const saved = existing ? await svc.update(existing.id, data, existing.version, SYSTEM_ACTOR) : await svc.create(data, SYSTEM_ACTOR);
    ids[p.slug] = saved.id;
    log(`provider '${p.slug}' ${existing ? "updated" : "created"}`);
    await db.emailDomain.upsert({
      where: { domain: p.domain },
      create: {
        domain: p.domain,
        providerId: saved.id,
        groupLabel: p.groupLabel,
        isActive: true,
        description: `Dummy domain -> ${p.slug}`,
      },
      update: { providerId: saved.id, isActive: true },
    });
    log(`  e-mail domain '${p.domain}' -> ${p.slug}`);
  }
  return ids;
}

async function applications(providerIds: string[]): Promise<void> {
  const { commands: svc } = createApplicationServices(ctx);
  const policy = await db.tokenPolicy.findFirstOrThrow({ where: { name: "Standard" } });
  const defs = [
    { name: "App A", port: 5174, description: "Dummy dashboard App A (React SPA)" },
    { name: "App B", port: 5175, description: "Dummy dashboard App B (React SPA)" },
  ];
  for (const d of defs) {
    const existing = await db.application.findFirst({ where: { name: d.name }, include: { oauthClient: true } });
    if (existing) {
      log(`application '${d.name}' already exists, client_id=${existing.oauthClient?.hydraClientId ?? "(none)"}`);
      continue;
    }
    const origin = `http://localhost:${d.port}`;
    const data: ApplicationData = applicationInputSchema.parse({
      general: {
        name: d.name,
        description: d.description,
        type: "SPA",
        owner: "Dummy Team",
        businessDomain: "Demo",
        environment: "DEVELOPMENT",
        logoUrl: "",
      },
      oauth: {
        tokenEndpointAuthMethod: "none",
        grantTypes: ["authorization_code", "refresh_token"],
        redirectUris: [`${origin}/callback`],
        postLogoutRedirectUris: [`${origin}/`],
        allowedCorsOrigins: [origin],
        scopes: ["openid", "profile", "email", "offline_access"],
        requireConsent: false,
        requirePkce: true,
      },
      identityProviders: { providerIds, defaultProviderId: providerIds[0] },
      token: {
        tokenPolicyId: policy.id,
        claims: [
          { claimName: "groups", source: "USER_CLAIM", value: "groups", target: "ID_TOKEN" },
          { claimName: "roles", source: "USER_CLAIM", value: "roles", target: "ID_TOKEN" },
        ],
      },
    });
    const issued = await svc.create(data, SYSTEM_ACTOR);
    log(`application '${d.name}' created, client_id=${issued.clientId}`);
  }
}

try {
  const ids = await providers();
  await applications(Object.values(ids));
  log("done");
} finally {
  await db.$disconnect();
}
