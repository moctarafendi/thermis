/**
 * Idempotent bootstrap. Safe to run on every deployment.
 *   - RBAC roles and permissions
 *   - built-in OIDC scopes, sample API resources, default token policies
 *   - Local Identity provider + bootstrap Super Administrator (local account)
 *   - the Thermis Admin Portal as a Hydra client managed like any other application
 *   - optional Azure AD / Azure AD B2C providers from AZURE_AD_* / AZURE_B2C_* env vars
 */
import { randomBytes } from "node:crypto";
import { PERMISSIONS, ROLE_DEFINITIONS, type ApplicationData } from "@thermis/shared";
import { loadEnv } from "../config/env.js";
import { buildHydraClient, buildLifespans, canonicalClient, hashClient } from "../hydra/client-mapper.js";
import { HydraAdmin } from "../hydra/hydra-admin.js";
import { createLogger } from "../lib/logger.js";
import { createPrisma } from "../lib/prisma.js";
import { AesGcmVault } from "../security/vault.js";
import { seedAzureProviders } from "./azure-providers.js";
import { hashPassword } from "../security/password.js";

const env = loadEnv();
const db = createPrisma(env.DATABASE_URL);
const hydra = new HydraAdmin(env.HYDRA_ADMIN_URL, env.HYDRA_PUBLIC_URL);
const log = (...a: unknown[]) => console.log("[seed]", ...a);

async function rbac() {
  for (const key of PERMISSIONS) await db.permission.upsert({ where: { key }, create: { key }, update: {} });
  const perms = await db.permission.findMany();
  for (const [key, def] of Object.entries(ROLE_DEFINITIONS)) {
    const role = await db.role.upsert({ where: { key }, create: { key, name: def.name, description: def.description }, update: { name: def.name, description: def.description } });
    await db.rolePermission.deleteMany({ where: { roleId: role.id } });
    await db.rolePermission.createMany({ data: def.permissions.map((p) => ({ roleId: role.id, permissionId: perms.find((x) => x.key === p)!.id })) });
  }
  log("roles:", Object.keys(ROLE_DEFINITIONS).join(", "));
}

async function catalog() {
  const identity = [
    { name: "openid", displayName: "Sign you in", description: "Verify your identity", claims: [] as string[], showInConsent: false },
    { name: "profile", displayName: "Your profile", description: "Name and username", claims: ["name", "given_name", "family_name", "preferred_username"] },
    { name: "email", displayName: "Your e-mail address", description: "E-mail address and whether it is verified", claims: ["email", "email_verified"] },
    { name: "offline_access", displayName: "Stay signed in", description: "Access your data while you are not using the application", claims: [] as string[] },
  ];
  for (const s of identity) {
    await db.scope.upsert({ where: { name: s.name }, create: { ...s, kind: "IDENTITY", system: true }, update: { system: true } });
  }
  const resources = [
    { name: "Customer API", audience: "https://api.thermis.local/customer", description: "Customer master data", scopes: [["customer.read", "Read customer data"], ["customer.write", "Modify customer data"]], permissions: ["customer:export", "customer:merge"] },
    { name: "Vehicle API", audience: "https://api.thermis.local/vehicle", description: "Vehicle registry", scopes: [["vehicle.read", "Read vehicle data"]], permissions: ["vehicle:recall-notify"] },
    { name: "Service API", audience: "https://api.thermis.local/service", description: "Service and maintenance records", scopes: [["service.read", "Read service history"]], permissions: [] as string[] },
  ];
  for (const r of resources) {
    const res = await db.apiResource.upsert({ where: { audience: r.audience }, create: { name: r.name, audience: r.audience, description: r.description }, update: {} });
    for (const [name, displayName] of r.scopes) {
      await db.scope.upsert({ where: { name: name! }, create: { name: name!, displayName: displayName!, kind: "RESOURCE", apiResourceId: res.id }, update: {} });
    }
    for (const p of r.permissions) {
      await db.resourcePermission.upsert({ where: { apiResourceId_name: { apiResourceId: res.id, name: p } }, create: { apiResourceId: res.id, name: p }, update: {} });
    }
  }
  const policies = [
    { name: "Standard", description: "Default lifetimes for business applications", accessTokenTtl: 3600, idTokenTtl: 3600, refreshTokenTtl: 30 * 86400, clientCredentialsTtl: 3600, system: true },
    { name: "High Security", description: "Short-lived tokens for privileged applications", accessTokenTtl: 900, idTokenTtl: 900, refreshTokenTtl: 8 * 3600, clientCredentialsTtl: 900, system: false },
  ];
  for (const p of policies) await db.tokenPolicy.upsert({ where: { name: p.name }, create: p, update: {} });
  log("catalog: scopes, API resources, token policies");
}

async function bootstrapAdmin() {
  const local = await db.identityProvider.upsert({
    where: { slug: "local" },
    create: { slug: "local", name: "Local Identity", type: "LOCAL", status: "ACTIVE", loginButtonLabel: "Sign in with a local account", displayOrder: 1000, trustEmail: true, description: "Built-in accounts for bootstrap and break-glass access" },
    update: {},
  });
  const email = (process.env.BOOTSTRAP_ADMIN_EMAIL ?? "admin@thermis.local").toLowerCase();
  let password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (!(await db.localAccount.findUnique({ where: { email } }))) {
    password ??= `${randomBytes(12).toString("base64url")}Aa1`;
    await db.localAccount.create({ data: { email, displayName: "Platform Administrator", passwordHash: await hashPassword(password) } });
    if (!process.env.BOOTSTRAP_ADMIN_PASSWORD) log(`created local account ${email} with generated password (shown once): ${password}`);
    else log(`created local account ${email}`);
  }
  const superAdmin = await db.role.findUniqueOrThrow({ where: { key: "SUPER_ADMIN" } });
  const admin = await db.administrator.upsert({ where: { email }, create: { email, displayName: "Platform Administrator", status: "INVITED" }, update: {} });
  await db.administratorRole.upsert({ where: { administratorId_roleId: { administratorId: admin.id, roleId: superAdmin.id } }, create: { administratorId: admin.id, roleId: superAdmin.id }, update: {} });
  log(`administrator ${email} (${admin.status}) has SUPER_ADMIN`);
  return local;
}

async function adminPortalClient(localProviderId: string) {
  const clientId = env.ADMIN_PORTAL_CLIENT_ID;
  const policy = await db.tokenPolicy.findUniqueOrThrow({ where: { name: "High Security" } });
  const data: ApplicationData = {
    general: { name: "Thermis Admin Portal", description: "The Thermis identity management portal itself", type: "WEB", owner: "Identity Platform Team", businessDomain: "Identity", environment: env.NODE_ENV === "production" ? "PRODUCTION" : "DEVELOPMENT", logoUrl: "" },
    oauth: {
      tokenEndpointAuthMethod: "client_secret_basic",
      jwksUri: "",
      grantTypes: ["authorization_code"],
      redirectUris: [`${env.PORTAL_ORIGIN}/api/auth/callback`],
      postLogoutRedirectUris: [`${env.PORTAL_ORIGIN}/login`],
      allowedCorsOrigins: [],
      scopes: ["openid", "profile", "email"],
      audiences: [],
      requireConsent: false,
      requirePkce: true,
    },
    identityProviders: { providerIds: [localProviderId], defaultProviderId: localProviderId },
    token: { tokenPolicyId: policy.id, claims: [] },
  };
  const token = { accessTokenTtl: policy.accessTokenTtl, idTokenTtl: policy.idTokenTtl, refreshTokenTtl: policy.refreshTokenTtl, clientCredentialsTtl: policy.clientCredentialsTtl, issueRefreshToken: false, accessTokenStrategy: "opaque" as const };

  let app = await db.application.findFirst({ where: { oauthClient: { hydraClientId: clientId } } });
  app ??= await db.application.create({
    data: { name: data.general.name, description: data.general.description, type: "WEB", owner: data.general.owner, businessDomain: "Identity", environment: data.general.environment, status: "PROVISIONING", tokenPolicyId: policy.id, requirePkce: true },
  });
  const desired = { ...buildHydraClient({ applicationId: app.id, data, audienceValues: [], token }), client_id: clientId, client_secret: env.ADMIN_PORTAL_CLIENT_SECRET };
  const existing = await hydra.getClient(clientId);
  if (existing) await hydra.replaceClient(clientId, desired);
  else await hydra.createClient(desired);
  const final = await hydra.setLifespans(clientId, buildLifespans(token));

  await db.$transaction(async (tx) => {
    await tx.application.update({ where: { id: app.id }, data: { status: "ACTIVE", statusReason: null } });
    const scopes = await tx.scope.findMany({ where: { name: { in: data.oauth.scopes } } });
    await tx.applicationScope.deleteMany({ where: { applicationId: app.id } });
    await tx.applicationScope.createMany({ data: scopes.map((s) => ({ applicationId: app.id, scopeId: s.id })) });
    await tx.applicationIdentityProvider.upsert({
      where: { applicationId_providerId: { applicationId: app.id, providerId: localProviderId } },
      create: { applicationId: app.id, providerId: localProviderId, isDefault: true },
      update: {},
    });
    const mirror = { clientType: "CONFIDENTIAL" as const, tokenEndpointAuthMethod: "client_secret_basic", grantTypes: final.grant_types ?? [], responseTypes: final.response_types ?? [], accessTokenStrategy: "opaque", skipConsent: true, configHash: hashClient(final), syncStatus: "IN_SYNC" as const, lastSyncedAt: new Date() };
    const oc = await tx.oAuthClient.upsert({ where: { hydraClientId: clientId }, create: { applicationId: app.id, hydraClientId: clientId, ...mirror }, update: mirror });
    await tx.redirectUri.deleteMany({ where: { oauthClientId: oc.id } });
    await tx.postLogoutRedirectUri.deleteMany({ where: { oauthClientId: oc.id } });
    await tx.redirectUri.createMany({ data: data.oauth.redirectUris.map((uri) => ({ oauthClientId: oc.id, uri })) });
    await tx.postLogoutRedirectUri.createMany({ data: data.oauth.postLogoutRedirectUris.map((uri) => ({ oauthClientId: oc.id, uri })) });
    if (!(await tx.clientCredential.count({ where: { oauthClientId: oc.id } }))) await tx.clientCredential.create({ data: { oauthClientId: oc.id, kind: "CLIENT_SECRET" } });
    const last = await tx.configurationHistory.findFirst({ where: { entityType: "APPLICATION", entityId: app.id }, orderBy: { version: "desc" } });
    await tx.configurationHistory.create({
      data: { entityType: "APPLICATION", entityId: app.id, version: (last?.version ?? 0) + 1, snapshot: JSON.parse(JSON.stringify({ application: data, hydra: canonicalClient(final) })), changeSummary: "Bootstrapped by seed", changedByEmail: "system" },
    });
  });
  log(`admin portal client '${clientId}' ${existing ? "updated" : "created"} in Hydra`);
}

try {
  await rbac();
  await catalog();
  const local = await bootstrapAdmin();
  await adminPortalClient(local.id);
  await seedAzureProviders({ env, db, hydra, vault: new AesGcmVault(env.THERMIS_ENCRYPTION_KEYS), logger: createLogger("warn") }, process.env, log);
  log("done");
} finally {
  await db.$disconnect();
}
