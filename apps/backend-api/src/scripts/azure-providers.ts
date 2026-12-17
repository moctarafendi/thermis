/**
 * Azure identity providers from environment variables — the Thermis equivalent of the
 * Duende `appsettings.json` sections `Authentication:AAD` and `Authentication:ADB2C`.
 *
 * Optional: a provider is created or updated only when its variables are set. Values go
 * through the same IdentityProviderService the portal uses (metadata discovery, validation,
 * AES-GCM encryption of the client secret, audit log and configuration history). A provider
 * configured here can still be edited in the portal, but the next seed run overwrites the
 * fields that are set in the environment.
 */
import type { IdentityProviderData } from "@thermis/shared";
import { identityProviderInputSchema } from "@thermis/shared";
import { SYSTEM_ACTOR, type AppContext } from "../context.js";
import { createIdentityProviderServices } from "../composition-root.js";

type Env = Record<string, string | undefined>;
const val = (env: Env, k: string) => env[k]?.trim() || undefined;
const list = (env: Env, k: string, sep: RegExp = /[,\s]+/) =>
  (val(env, k) ?? "")
    .split(sep)
    .map((x) => x.trim())
    .filter(Boolean);

export interface AzureProviderFromEnv {
  slug: string;
  input: Record<string, unknown>;
  /**
   * Duende `RegisteredDomains`: e-mail domains routed to this provider by the e-mail-first page.
   * Without them, a user typing name@ai.astra.co.id gets "Invalid e-mail domain".
   */
  emailDomains: { domain: string; groupLabel: string }[];
  /**
   * Applications that may sign in with this provider: "*" (every user-facing application except
   * the Thermis admin portal), or a list of client IDs / application names. Empty = none.
   */
  applications: "*" | string[];
}

const domainsOf = (env: Env, prefix: string, defaultGroup: string) => {
  const group = val(env, `${prefix}_GROUP_LABEL`) ?? defaultGroup;
  return list(env, `${prefix}_EMAIL_DOMAINS`).map((d) => ({ domain: d.toLowerCase().replace(/^@/, ""), groupLabel: group }));
};

const appsOf = (env: Env, prefix: string): "*" | string[] => {
  const raw = val(env, `${prefix}_APPLICATIONS`);
  if (raw === undefined || raw === "*") return "*";
  if (raw === "-" || raw.toLowerCase() === "none") return [];
  // Comma-separated only: application names may contain spaces ("App B").
  return list(env, `${prefix}_APPLICATIONS`, /,/);
};

/** Returns the provider inputs described by the environment (without touching the database). */
export function azureProvidersFromEnv(env: Env): AzureProviderFromEnv[] {
  const out: AzureProviderFromEnv[] = [];
  const common = (prefix: string, defaults: { slug: string; name: string; label: string }) => ({
    slug: val(env, `${prefix}_SLUG`) ?? defaults.slug,
    name: val(env, `${prefix}_NAME`) ?? defaults.name,
    loginButtonLabel: val(env, `${prefix}_BUTTON_LABEL`) ?? defaults.label,
    status: "ACTIVE",
    clientId: val(env, `${prefix}_CLIENT_ID`),
    clientSecret: val(env, `${prefix}_CLIENT_SECRET`),
    passwordResetUrl: val(env, `${prefix}_PASSWORD_RESET_URL`) ?? "",
    changePasswordUrl: val(env, `${prefix}_CHANGE_PASSWORD_URL`) ?? "",
    userLookupEnabled: val(env, `${prefix}_USER_LOOKUP`) === "true",
    scopes: ["openid", "profile", "email"],
  });

  // Authentication:AAD (workforce, AI HO/SO)
  if (val(env, "AZURE_AD_TENANT_ID") || val(env, "AZURE_AD_CLIENT_ID")) {
    const c = common("AZURE_AD", { slug: "astra-ad", name: "Astra Azure AD", label: "Sign in with Microsoft" });
    out.push({
      slug: c.slug,
      input: { type: "ENTRA_ID", ...c, tenantId: val(env, "AZURE_AD_TENANT_ID"), tenancy: "SINGLE_TENANT", trustEmail: true },
      emailDomains: domainsOf(env, "AZURE_AD", "AIHO-SO"),
      applications: appsOf(env, "AZURE_AD"),
    });
  }
  // Authentication:ADB2C (AFFCO)
  if (val(env, "AZURE_B2C_TENANT_ID") || val(env, "AZURE_B2C_CLIENT_ID")) {
    const c = common("AZURE_B2C", { slug: "astra-b2c", name: "Astra AD B2C", label: "Sign in (affiliate)" });
    // B2C does not issue the `email` scope; offline/openid are enough for the sign-in user flow.
    out.push({
      slug: c.slug,
      input: {
        type: "AZURE_AD_B2C",
        ...c,
        scopes: ["openid"],
        trustEmail: true,
        tenantId: val(env, "AZURE_B2C_TENANT_ID"),
        tenantName: val(env, "AZURE_B2C_TENANT_NAME"),
        policy: val(env, "AZURE_B2C_POLICY"),
        customDomain: val(env, "AZURE_B2C_CUSTOM_DOMAIN") ?? "",
      },
      emailDomains: domainsOf(env, "AZURE_B2C", "AFFCO"),
      applications: appsOf(env, "AZURE_B2C"),
    });
  }
  return out;
}

export async function seedAzureProviders(ctx: AppContext, env: Env, log: (...a: unknown[]) => void) {
  const wanted = azureProvidersFromEnv(env);
  if (!wanted.length) return log("azure providers: none configured in env (AZURE_AD_* / AZURE_B2C_*), skipped");
  const { commands: svc } = createIdentityProviderServices(ctx);
  for (const { slug, input, emailDomains, applications } of wanted) {
    const existing = await ctx.db.identityProvider.findUnique({ where: { slug }, select: { id: true, version: true } });
    const parsed = identityProviderInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new Error(
        `Azure provider '${slug}' from env is invalid:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
      );
    }
    const data = parsed.data as IdentityProviderData;
    if (!existing && "clientSecret" in data && !data.clientSecret)
      throw new Error(`Azure provider '${slug}': *_CLIENT_SECRET is required to create it`);
    if (existing) await svc.update(existing.id, data, existing.version, SYSTEM_ACTOR);
    else await svc.create(data, SYSTEM_ACTOR);
    log(`azure provider '${slug}' (${data.type}) ${existing ? "updated" : "created"} from env`);

    const provider = await ctx.db.identityProvider.findUniqueOrThrow({ where: { slug }, select: { id: true } });
    await routeDomains(ctx, provider.id, slug, emailDomains, log);
    await assignApplications(ctx, provider.id, slug, applications, env, log);
  }
}

/** Points each e-mail domain at the provider (moving it away from a mock / previous provider). */
async function routeDomains(
  ctx: AppContext,
  providerId: string,
  slug: string,
  domains: AzureProviderFromEnv["emailDomains"],
  log: (...a: unknown[]) => void,
) {
  if (!domains.length) {
    const owned = await ctx.db.emailDomain.count({ where: { providerId } });
    if (!owned)
      log(
        `  ! '${slug}' owns no e-mail domain: set ${slug === "astra-b2c" ? "AZURE_B2C" : "AZURE_AD"}_EMAIL_DOMAINS or add one in the portal (E-mail domains), otherwise the e-mail-first page cannot route users to it`,
      );
    return;
  }
  for (const { domain, groupLabel } of domains) {
    if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))
      throw new Error(`'${slug}': '${domain}' is not a valid e-mail domain`);
    const before = await ctx.db.emailDomain.findUnique({ where: { domain }, include: { provider: { select: { slug: true } } } });
    await ctx.db.emailDomain.upsert({
      where: { domain },
      create: { domain, providerId, groupLabel, isActive: true },
      update: { providerId, groupLabel, isActive: true },
    });
    log(
      `  e-mail domain ${domain} (${groupLabel}) -> ${slug}${before && before.providerId !== providerId ? ` (was ${before.provider.slug})` : ""}`,
    );
  }
}

/** Lets the listed applications (or every user-facing one) sign in with the provider. */
async function assignApplications(
  ctx: AppContext,
  providerId: string,
  slug: string,
  wanted: AzureProviderFromEnv["applications"],
  env: Env,
  log: (...a: unknown[]) => void,
) {
  const adminClientId = env.ADMIN_PORTAL_CLIENT_ID ?? "thermis-admin-portal";
  const apps = await ctx.db.application.findMany({
    where: { type: { not: "M2M" } },
    select: { id: true, name: true, oauthClient: { select: { hydraClientId: true } } },
  });
  const selected =
    wanted === "*"
      ? apps.filter((a) => a.oauthClient?.hydraClientId !== adminClientId)
      : apps.filter((a) => wanted.some((w) => w === a.oauthClient?.hydraClientId || w.toLowerCase() === a.name.toLowerCase()));
  if (wanted !== "*") {
    const missing = wanted.filter(
      (w) => !selected.some((a) => w === a.oauthClient?.hydraClientId || w.toLowerCase() === a.name.toLowerCase()),
    );
    if (missing.length) log(`  ! '${slug}': no application with client ID / name ${missing.join(", ")}`);
  }
  if (!selected.length) return;
  const res = await ctx.db.applicationIdentityProvider.createMany({
    data: selected.map((a) => ({ applicationId: a.id, providerId })),
    skipDuplicates: true,
  });
  log(`  '${slug}' allowed for ${selected.map((a) => a.name).join(", ")}${res.count ? ` (${res.count} newly assigned)` : ""}`);
}
