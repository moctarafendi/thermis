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
import { IdentityProviderService } from "../modules/identity-providers/identity-provider.service.js";

type Env = Record<string, string | undefined>;
const val = (env: Env, k: string) => env[k]?.trim() || undefined;

/** Returns the provider inputs described by the environment (without touching the database). */
export function azureProvidersFromEnv(env: Env): { slug: string; input: Record<string, unknown> }[] {
  const out: { slug: string; input: Record<string, unknown> }[] = [];
  const common = (prefix: string, defaults: { slug: string; name: string; label: string }) => ({
    slug: val(env, `${prefix}_SLUG`) ?? defaults.slug,
    name: val(env, `${prefix}_NAME`) ?? defaults.name,
    loginButtonLabel: val(env, `${prefix}_BUTTON_LABEL`) ?? defaults.label,
    status: "ACTIVE",
    clientId: val(env, `${prefix}_CLIENT_ID`),
    clientSecret: val(env, `${prefix}_CLIENT_SECRET`),
    passwordResetUrl: val(env, `${prefix}_PASSWORD_RESET_URL`) ?? "",
    userLookupEnabled: val(env, `${prefix}_USER_LOOKUP`) === "true",
    scopes: ["openid", "profile", "email"],
  });

  // Authentication:AAD (workforce, AI HO/SO)
  if (val(env, "AZURE_AD_TENANT_ID") || val(env, "AZURE_AD_CLIENT_ID")) {
    const c = common("AZURE_AD", { slug: "astra-ad", name: "Astra Azure AD", label: "Sign in with Microsoft" });
    out.push({ slug: c.slug, input: { type: "ENTRA_ID", ...c, tenantId: val(env, "AZURE_AD_TENANT_ID"), tenancy: "SINGLE_TENANT", trustEmail: true } });
  }
  // Authentication:ADB2C (AFFCO)
  if (val(env, "AZURE_B2C_TENANT_ID") || val(env, "AZURE_B2C_CLIENT_ID")) {
    const c = common("AZURE_B2C", { slug: "astra-b2c", name: "Astra AD B2C", label: "Sign in (affiliate)" });
    // B2C does not issue the `email` scope; offline/openid are enough for the sign-in user flow.
    out.push({
      slug: c.slug,
      input: { type: "AZURE_AD_B2C", ...c, scopes: ["openid"], tenantId: val(env, "AZURE_B2C_TENANT_ID"), tenantName: val(env, "AZURE_B2C_TENANT_NAME"), policy: val(env, "AZURE_B2C_POLICY"), customDomain: val(env, "AZURE_B2C_CUSTOM_DOMAIN") ?? "" },
    });
  }
  return out;
}

export async function seedAzureProviders(ctx: AppContext, env: Env, log: (...a: unknown[]) => void) {
  const wanted = azureProvidersFromEnv(env);
  if (!wanted.length) return log("azure providers: none configured in env (AZURE_AD_* / AZURE_B2C_*), skipped");
  const svc = new IdentityProviderService(ctx);
  for (const { slug, input } of wanted) {
    const existing = await ctx.db.identityProvider.findUnique({ where: { slug }, select: { id: true, version: true } });
    const parsed = identityProviderInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new Error(`Azure provider '${slug}' from env is invalid:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
    }
    const data = parsed.data as IdentityProviderData;
    if (!existing && "clientSecret" in data && !data.clientSecret) throw new Error(`Azure provider '${slug}': *_CLIENT_SECRET is required to create it`);
    if (existing) await svc.update(existing.id, data, existing.version, SYSTEM_ACTOR);
    else await svc.create(data, SYSTEM_ACTOR);
    log(`azure provider '${slug}' (${data.type}) ${existing ? "updated" : "created"} from env`);
  }
}
