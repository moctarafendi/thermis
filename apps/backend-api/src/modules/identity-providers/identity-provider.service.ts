import { randomUUID } from "node:crypto";
import type {
  DiscoveredMetadata,
  DiscoveryRequest,
  HealthStatus,
  IdentityProviderData,
  IdentityProviderDetail,
  IdentityProviderSummary,
  ProviderCheck,
  ProviderHealthResult,
} from "@thermis/shared";
import {
  checkClientCredentials,
  checkJwks,
  checkScopes,
  checkTls,
  discoverMetadata,
  proxyFor,
  proxySettings,
  validateMetadata,
  type DiscoveryResult,
  type SafeFetchOptions,
} from "@thermis/server-kit";
import type { Actor, AppContext } from "../../context.js";
import { AppError } from "../../lib/errors.js";
import type { Prisma, Tx } from "../../lib/prisma.js";
import { diff } from "../../security/redact.js";
import { audit, auditFailure, recordHistory } from "../audit/audit.service.js";
import { adapterFor, genericAdapter, providerAuthority, type AdapterSettings, type ProviderAdapter } from "./provider-adapters.js";

const include = {
  oidc: true,
  entraId: true,
  azureB2c: true,
  externalId: true,
  claimMappings: { orderBy: { targetClaim: "asc" } },
  applications: { include: { application: { select: { id: true, name: true } } } },
  healthChecks: { orderBy: { checkedAt: "desc" }, take: 10 },
} satisfies Prisma.IdentityProviderInclude;

type LoadedProvider = Prisma.IdentityProviderGetPayload<{ include: typeof include }>;
type OidcInput = Exclude<IdentityProviderData, { type: "LOCAL" }>;

const secretContext = (providerId: string) => `idp:${providerId}:client_secret`;

export class IdentityProviderService {
  private readonly settings: AdapterSettings;

  constructor(private readonly ctx: AppContext) {
    this.settings = {
      allowInsecure: ctx.env.ALLOW_INSECURE_DISCOVERY,
      genericHostAllowlist: ctx.env.DISCOVERY_HOST_ALLOWLIST.split(",").map((s) => s.trim()).filter(Boolean),
    };
  }

  callbackUrl(slug: string) {
    return `${this.ctx.env.AUTH_APP_PUBLIC_URL.replace(/\/$/, "")}/federation/callback/${slug}`;
  }

  // ─────────────────────────────── queries ───────────────────────────────

  async list(): Promise<IdentityProviderSummary[]> {
    const rows = await this.ctx.db.identityProvider.findMany({
      include: { oidc: { select: { issuer: true } }, _count: { select: { applications: true } } },
      orderBy: [{ displayOrder: "asc" }, { name: "asc" }],
    });
    return rows.map((p) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      type: p.type,
      tenant: p.tenant ?? "",
      status: p.status,
      healthStatus: p.healthStatus,
      lastHealthCheckAt: p.lastHealthCheckAt?.toISOString() ?? null,
      issuer: p.oidc?.issuer ?? null,
      applicationCount: p._count.applications,
      updatedAt: p.updatedAt.toISOString(),
    }));
  }

  async get(id: string): Promise<IdentityProviderDetail> {
    return this.toDetail(await this.load(id));
  }

  // ─────────────────────────────── discovery / testing ───────────────────────────────

  async discover(req: DiscoveryRequest): Promise<DiscoveryResult & { authority: string; discoveryUrl: string }> {
    const adapter = adapterFor(req, this.settings);
    const result = await discoverMetadata(adapter.discoveryUrl, adapter.expectation, adapter.fetchOptions);
    return { ...result, authority: adapter.authority, discoveryUrl: adapter.discoveryUrl };
  }

  /** Test an unsaved configuration. The submitted secret is used once and never stored. */
  async testDraft(input: IdentityProviderData): Promise<ProviderHealthResult> {
    if (input.type === "LOCAL") return this.testLocal();
    const adapter = this.adapterForInput(input);
    const slug = input.slug ?? "draft";
    return this.runChecks(adapter, input.type === "GENERIC_OIDC" && input.mode === "manual" ? manualMetadataRaw(input) : null, {
      clientId: input.clientId,
      clientSecret: input.clientSecret ?? null,
      authMethod: input.type === "GENERIC_OIDC" ? input.tokenEndpointAuthMethod : "client_secret_post",
      scopes: input.scopes,
      callbackUrl: this.callbackUrl(slug),
    });
  }

  async test(id: string, actor: Actor): Promise<ProviderHealthResult> {
    const p = await this.load(id);
    let result: ProviderHealthResult;
    if (p.type === "LOCAL") {
      result = await this.testLocal();
    } else {
      if (!p.oidc) throw AppError.conflict("Provider has no OIDC configuration");
      const adapter = this.adapterForRow(p);
      const manual = p.type === "GENERIC_OIDC" && !p.oidc.discoveryUrl;
      result = await this.runChecks(adapter, manual ? rowMetadataRaw(p.oidc) : null, {
        clientId: p.oidc.clientId,
        clientSecret: p.oidc.clientSecretEnvelope ? this.ctx.vault.decrypt(p.oidc.clientSecretEnvelope, secretContext(p.id)) : null,
        authMethod: p.oidc.tokenEndpointAuthMethod,
        scopes: p.oidc.scopes,
        callbackUrl: this.callbackUrl(p.slug),
      });
    }
    const saved = await this.ctx.db.$transaction(async (tx) => {
      const row = await tx.providerHealthCheck.create({
        data: { providerId: id, status: result.status, checks: result.checks as unknown as Prisma.InputJsonValue, durationMs: result.durationMs, triggeredBy: actor.email },
      });
      await tx.identityProvider.update({ where: { id }, data: { healthStatus: result.status, lastHealthCheckAt: row.checkedAt } });
      return row;
    });
    return { ...result, id: saved.id, checkedAt: saved.checkedAt.toISOString() };
  }

  private async runChecks(
    adapter: ProviderAdapter,
    manualRaw: Record<string, unknown> | null,
    rp: { clientId: string; clientSecret: string | null; authMethod: string; scopes: string[]; callbackUrl: string },
  ): Promise<ProviderHealthResult> {
    const started = Date.now();
    // Everything logged here is safe to share: no client secret, no query strings; only whether a secret exists.
    const log = this.ctx.logger.child({ component: "provider-test", testId: randomUUID().slice(0, 8) });
    log.info(
      {
        discoveryUrl: adapter.discoveryUrl,
        authority: adapter.authority,
        manualMetadata: !!manualRaw,
        clientId: rp.clientId,
        hasClientSecret: !!rp.clientSecret,
        authMethod: rp.authMethod,
        scopes: rp.scopes,
        callbackUrl: rp.callbackUrl,
        hostAllowList: adapter.fetchOptions.allowedHostSuffixes ?? null,
        outbound: outboundInfo(adapter.discoveryUrl, adapter.fetchOptions),
      },
      "provider test started",
    );
    const note = (c: ProviderCheck, ms: number) => {
      const fields = { check: c.id, status: c.status, ms, detail: c.detail };
      if (c.status === "fail") log.warn(fields, `provider test check ${c.id}: ${c.status}`);
      else log.info(fields, `provider test check ${c.id}: ${c.status}`);
    };
    const timed = async (p: Promise<ProviderCheck>): Promise<ProviderCheck> => {
      const t = Date.now();
      const c = await p;
      note(c, Date.now() - t);
      return c;
    };
    try {
      const checks: ProviderCheck[] = [];
      const t0 = Date.now();
      const discovery = manualRaw
        ? validateMetadata(manualRaw, adapter.discoveryUrl, adapter.expectation, adapter.fetchOptions, [
            { id: "discovery", label: "Discovery metadata", status: "warn", detail: "Manual configuration: discovery not used, provider capabilities not verified" },
          ])
        : await discoverMetadata(adapter.discoveryUrl, adapter.expectation, adapter.fetchOptions);
      for (const c of discovery.checks) note(c, Date.now() - t0);
      checks.push(...discovery.checks);
      const md = discovery.metadata;
      if (md) {
        const [tls, jwks, creds] = await Promise.all([
          timed(checkTls(md.issuer.startsWith("https:") ? md.tokenEndpoint : md.issuer, adapter.fetchOptions)),
          timed(checkJwks(md.jwksUri, adapter.fetchOptions)),
          timed(checkClientCredentials(md.tokenEndpoint, rp.clientId, rp.clientSecret, rp.authMethod, rp.callbackUrl, adapter.fetchOptions)),
        ]);
        const scopes: ProviderCheck = manualRaw ? { id: "scopes", label: "Required OIDC scopes", status: rp.scopes.includes("openid") ? "pass" : "fail", detail: rp.scopes.join(" ") } : checkScopes(rp.scopes, md.scopesSupported);
        note(scopes, 0);
        checks.push(tls, jwks, creds, scopes);
      } else {
        log.warn({ reason: "discovery produced no usable metadata; the remaining checks were skipped" }, "provider test stopped early");
      }
      const status = overall(checks);
      const summary = { status, durationMs: Date.now() - started, failed: checks.filter((c) => c.status === "fail").map((c) => c.id) };
      if (status === "UNHEALTHY") log.warn(summary, "provider test finished");
      else log.info(summary, "provider test finished");
      return { status, checks, durationMs: Date.now() - started, checkedAt: new Date().toISOString() };
    } catch (err) {
      log.error({ err, durationMs: Date.now() - started }, "provider test crashed");
      throw err;
    }
  }

  private async testLocal(): Promise<ProviderHealthResult> {
    const started = Date.now();
    const [active, locked] = await Promise.all([
      this.ctx.db.localAccount.count({ where: { status: "ACTIVE" } }),
      this.ctx.db.localAccount.count({ where: { lockedUntil: { gt: new Date() } } }),
    ]);
    const checks: ProviderCheck[] = [
      { id: "store", label: "Local identity store", status: "pass", detail: "Database reachable" },
      { id: "accounts", label: "Active accounts", status: active > 0 ? "pass" : "warn", detail: `${active} active, ${locked} temporarily locked` },
    ];
    return { status: overall(checks), checks, durationMs: Date.now() - started, checkedAt: new Date().toISOString() };
  }

  // ─────────────────────────────── commands ───────────────────────────────

  async create(input: IdentityProviderData, actor: Actor): Promise<IdentityProviderDetail> {
    if (input.type === "LOCAL" && (await this.ctx.db.identityProvider.count({ where: { type: "LOCAL" } })) > 0) {
      throw AppError.conflict("A Local Identity provider already exists");
    }
    if (input.type !== "LOCAL" && input.type !== "GENERIC_OIDC" && !input.clientSecret) {
      throw AppError.validation([{ path: "clientSecret", message: "Client secret is required" }]);
    }
    if (input.type === "GENERIC_OIDC" && input.tokenEndpointAuthMethod !== "none" && !input.clientSecret) {
      throw AppError.validation([{ path: "clientSecret", message: "Client secret is required for this authentication method" }]);
    }
    const id = randomUUID();
    const slug = await this.uniqueSlug(input.slug ?? slugify(input.name));
    const metadata = input.type === "LOCAL" ? null : await this.resolveMetadata(input);
    await this.ctx.db.$transaction(async (tx) => {
      await tx.identityProvider.create({ data: { id, slug, ...this.commonColumns(input) } });
      await this.writeTypeConfig(tx, id, input, metadata, true);
      await recordHistory(tx, actor, "IDENTITY_PROVIDER", id, this.snapshot(input, metadata), "Identity provider created");
      await audit(tx, actor, {
        action: "identity_provider.created",
        targetType: "identity_provider",
        targetId: id,
        targetName: input.name,
        details: { type: input.type, status: input.status, issuer: metadata?.issuer ?? null },
      });
    });
    return this.get(id);
  }

  async update(id: string, input: IdentityProviderData, expectedVersion: number, actor: Actor): Promise<IdentityProviderDetail> {
    const existing = await this.load(id);
    if (existing.version !== expectedVersion) throw AppError.versionConflict();
    if (existing.type !== input.type) throw AppError.validation([{ path: "type", message: "The provider type cannot be changed" }]);
    if (input.slug && input.slug !== existing.slug && (await this.ctx.db.identityProvider.count({ where: { slug: input.slug } }))) {
      throw AppError.validation([{ path: "slug", message: "Slug already in use" }]);
    }
    if (input.status === "DISABLED" && existing.status !== "DISABLED") {
      const active = existing.applications.length;
      if (active) this.ctx.logger.info({ id, active }, "disabling a provider that is assigned to applications");
    }
    let metadata: DiscoveredMetadata | null = null;
    try {
      metadata = input.type === "LOCAL" ? null : await this.resolveMetadata(input);
    } catch (err) {
      await auditFailure(this.ctx.db, actor, { action: "identity_provider.updated", targetType: "identity_provider", targetId: id, targetName: existing.name }, err);
      throw err;
    }
    const before = this.toDetail(existing);
    await this.ctx.db.$transaction(async (tx) => {
      const res = await tx.identityProvider.updateMany({
        where: { id, version: expectedVersion },
        data: { ...this.commonColumns(input), ...(input.slug ? { slug: input.slug } : {}), version: { increment: 1 } },
      });
      if (res.count === 0) throw AppError.versionConflict();
      await this.writeTypeConfig(tx, id, input, metadata, false);
      const after = this.snapshot(input, metadata);
      const changes = diff(detailSnapshot(before), after);
      if ("clientSecret" in input && input.clientSecret) changes.push({ path: "clientSecret", from: "[REDACTED]", to: "[REDACTED] (replaced)" });
      await recordHistory(tx, actor, "IDENTITY_PROVIDER", id, after, changes.length ? `Updated ${[...new Set(changes.map((c) => c.path.split(".")[0]))].join(", ")}` : "No effective changes");
      await audit(tx, actor, { action: "identity_provider.updated", targetType: "identity_provider", targetId: id, targetName: input.name, details: { changes } });
    });
    return this.get(id);
  }

  async delete(id: string, actor: Actor): Promise<void> {
    const p = await this.load(id);
    if (p.applications.length) {
      throw AppError.conflict(`Provider is assigned to ${p.applications.length} application(s): ${p.applications.map((a) => a.application.name).slice(0, 5).join(", ")}. Unassign it first.`);
    }
    const domains = await this.ctx.db.emailDomain.findMany({ where: { providerId: id }, select: { domain: true }, take: 5 });
    if (domains.length) {
      throw AppError.conflict(`Provider owns e-mail domains (${domains.map((d) => d.domain).join(", ")}). Remove or remap them first.`);
    }
    await this.ctx.db.$transaction(async (tx) => {
      await recordHistory(tx, actor, "IDENTITY_PROVIDER", id, { deleted: true, name: p.name, type: p.type }, "Identity provider deleted");
      await tx.identityProvider.delete({ where: { id } });
      await audit(tx, actor, { action: "identity_provider.deleted", targetType: "identity_provider", targetId: id, targetName: p.name, details: { type: p.type } });
    });
  }

  async history(id: string) {
    await this.load(id);
    const rows = await this.ctx.db.configurationHistory.findMany({ where: { entityType: "IDENTITY_PROVIDER", entityId: id }, orderBy: { version: "desc" }, take: 100 });
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  private async load(id: string): Promise<LoadedProvider> {
    const p = await this.ctx.db.identityProvider.findUnique({ where: { id }, include });
    if (!p) throw AppError.notFound("Identity provider");
    return p;
  }

  private adapterForInput(input: OidcInput): ProviderAdapter {
    if (input.type === "GENERIC_OIDC" && input.mode === "manual") {
      return genericAdapter(input.issuer ? `${input.issuer.replace(/\/$/, "")}/.well-known/openid-configuration` : "", input.issuer, this.settings);
    }
    return adapterFor(input as DiscoveryRequest, this.settings);
  }

  private adapterForRow(p: LoadedProvider): ProviderAdapter {
    if (p.entraId) return adapterFor({ type: "ENTRA_ID", tenantId: p.entraId.tenantId, tenancy: p.entraId.tenancy, cloudInstance: p.entraId.cloudInstance as never }, this.settings);
    if (p.azureB2c) return adapterFor({ type: "AZURE_AD_B2C", tenantName: p.azureB2c.tenantName, tenantId: p.azureB2c.tenantId, policy: p.azureB2c.policy, customDomain: p.azureB2c.customDomain ?? "" }, this.settings);
    if (p.externalId) return adapterFor({ type: "ENTRA_EXTERNAL_ID", tenantSubdomain: p.externalId.tenantSubdomain, tenantId: p.externalId.tenantId, customDomain: p.externalId.customDomain ?? "" }, this.settings);
    return genericAdapter(p.oidc?.discoveryUrl ?? "", p.oidc?.issuer ?? "", this.settings);
  }

  /** Discovery (validated) or manual endpoints (validated). Throws with the failed checks. */
  private async resolveMetadata(input: OidcInput): Promise<DiscoveredMetadata> {
    const adapter = this.adapterForInput(input);
    const result =
      input.type === "GENERIC_OIDC" && input.mode === "manual"
        ? validateMetadata(manualMetadataRaw(input), adapter.discoveryUrl, adapter.expectation, adapter.fetchOptions)
        : await discoverMetadata(adapter.discoveryUrl, adapter.expectation, adapter.fetchOptions);
    if (!result.metadata) {
      const failed = result.checks.filter((c) => c.status === "fail");
      throw AppError.validation(failed.map((c) => ({ path: `metadata.${c.id}`, message: `${c.label}: ${c.detail}` })));
    }
    if (input.type === "GENERIC_OIDC" && input.mode === "manual") result.metadata.discoveryUrl = "";
    return result.metadata;
  }

  private commonColumns(input: IdentityProviderData) {
    return {
      name: input.name,
      type: input.type,
      description: input.description || null,
      tenant: input.tenant || null,
      status: input.status,
      loginButtonLabel: input.loginButtonLabel || null,
      displayOrder: input.displayOrder,
      trustEmail: input.trustEmail,
      userLookupEnabled: input.userLookupEnabled,
      passwordResetUrl: input.passwordResetUrl || null,
      changePasswordUrl: input.changePasswordUrl || null,
    };
  }

  private async writeTypeConfig(tx: Tx, id: string, input: IdentityProviderData, md: DiscoveredMetadata | null, isCreate: boolean) {
    await tx.providerClaimMapping.deleteMany({ where: { providerId: id } });
    if (input.claimMappings.length) {
      await tx.providerClaimMapping.createMany({ data: input.claimMappings.map((m) => ({ providerId: id, ...m })) });
    }
    if (input.type === "LOCAL" || !md) return;

    const secretEnvelope = input.clientSecret ? this.ctx.vault.encrypt(input.clientSecret, secretContext(id)) : undefined;
    const authMethod = input.type === "GENERIC_OIDC" ? input.tokenEndpointAuthMethod : "client_secret_post";
    const oidc = {
      issuer: md.issuer,
      discoveryUrl: md.discoveryUrl || null,
      clientId: input.clientId,
      tokenEndpointAuthMethod: authMethod,
      authorizationEndpoint: md.authorizationEndpoint,
      tokenEndpoint: md.tokenEndpoint,
      userinfoEndpoint: md.userinfoEndpoint,
      jwksUri: md.jwksUri,
      endSessionEndpoint: md.endSessionEndpoint,
      scopes: input.scopes,
      responseType: "code",
      usePkce: input.type === "GENERIC_OIDC" ? input.usePkce : true,
      metadataFetchedAt: new Date(),
    };
    if (isCreate) {
      await tx.oidcProviderConfig.create({ data: { providerId: id, ...oidc, clientSecretEnvelope: secretEnvelope ?? null } });
    } else {
      await tx.oidcProviderConfig.update({
        where: { providerId: id },
        data: { ...oidc, ...(secretEnvelope ? { clientSecretEnvelope: secretEnvelope } : authMethod === "none" ? { clientSecretEnvelope: null } : {}) },
      });
    }
    if (input.type === "ENTRA_ID") {
      const data = { tenantId: input.tenantId, tenancy: input.tenancy, allowedTenantIds: input.allowedTenantIds.map((t) => t.toLowerCase()), cloudInstance: input.cloudInstance };
      await tx.entraIdConfig.upsert({ where: { providerId: id }, create: { providerId: id, ...data }, update: data });
    }
    if (input.type === "AZURE_AD_B2C") {
      const data = { tenantName: input.tenantName, tenantId: input.tenantId, policy: input.policy, customDomain: input.customDomain || null };
      await tx.azureB2CConfig.upsert({ where: { providerId: id }, create: { providerId: id, ...data }, update: data });
    }
    if (input.type === "ENTRA_EXTERNAL_ID") {
      const data = { tenantSubdomain: input.tenantSubdomain, tenantId: input.tenantId, customDomain: input.customDomain || null };
      await tx.entraExternalIdConfig.upsert({ where: { providerId: id }, create: { providerId: id, ...data }, update: data });
    }
  }

  private async uniqueSlug(base: string): Promise<string> {
    const root = base || "provider";
    for (let i = 0; i < 50; i++) {
      const candidate = i === 0 ? root : `${root.slice(0, 45)}-${i + 1}`;
      if (!(await this.ctx.db.identityProvider.count({ where: { slug: candidate } }))) return candidate;
    }
    return `${root.slice(0, 40)}-${randomUUID().slice(0, 8)}`;
  }

  private snapshot(input: IdentityProviderData, md: DiscoveredMetadata | null) {
    const { clientSecret: _omit, ...rest } = input as IdentityProviderData & { clientSecret?: string };
    return { ...rest, metadata: md };
  }

  private toDetail(p: LoadedProvider): IdentityProviderDetail {
    const authority = providerAuthority(p) ?? "";
    return {
      id: p.id,
      version: p.version,
      name: p.name,
      slug: p.slug,
      type: p.type,
      tenant: p.tenant ?? "",
      status: p.status,
      healthStatus: p.healthStatus,
      lastHealthCheckAt: p.lastHealthCheckAt?.toISOString() ?? null,
      issuer: p.oidc?.issuer ?? null,
      applicationCount: p.applications.length,
      updatedAt: p.updatedAt.toISOString(),
      description: p.description ?? "",
      loginButtonLabel: p.loginButtonLabel ?? "",
      displayOrder: p.displayOrder,
      trustEmail: p.trustEmail,
      userLookupEnabled: p.userLookupEnabled,
      passwordResetUrl: p.passwordResetUrl ?? "",
      changePasswordUrl: p.changePasswordUrl ?? "",
      callbackUrl: this.callbackUrl(p.slug),
      oidc: p.oidc
        ? {
            issuer: p.oidc.issuer,
            discoveryUrl: p.oidc.discoveryUrl,
            clientId: p.oidc.clientId,
            hasClientSecret: !!p.oidc.clientSecretEnvelope,
            tokenEndpointAuthMethod: p.oidc.tokenEndpointAuthMethod,
            authorizationEndpoint: p.oidc.authorizationEndpoint,
            tokenEndpoint: p.oidc.tokenEndpoint,
            userinfoEndpoint: p.oidc.userinfoEndpoint,
            jwksUri: p.oidc.jwksUri,
            endSessionEndpoint: p.oidc.endSessionEndpoint,
            scopes: p.oidc.scopes,
            responseType: p.oidc.responseType,
            usePkce: p.oidc.usePkce,
            metadataFetchedAt: p.oidc.metadataFetchedAt?.toISOString() ?? null,
          }
        : null,
      entraId: p.entraId ? { tenantId: p.entraId.tenantId, tenancy: p.entraId.tenancy, allowedTenantIds: p.entraId.allowedTenantIds, cloudInstance: p.entraId.cloudInstance, authority } : null,
      azureB2c: p.azureB2c ? { tenantName: p.azureB2c.tenantName, tenantId: p.azureB2c.tenantId, policy: p.azureB2c.policy, customDomain: p.azureB2c.customDomain ?? "", authority } : null,
      externalId: p.externalId ? { tenantSubdomain: p.externalId.tenantSubdomain, tenantId: p.externalId.tenantId, customDomain: p.externalId.customDomain ?? "", authority } : null,
      claimMappings: p.claimMappings.map((m) => ({ sourceClaim: m.sourceClaim, targetClaim: m.targetClaim })),
      applications: p.applications.map((a) => a.application),
      recentChecks: p.healthChecks.map((h) => ({
        id: h.id,
        status: h.status,
        checks: h.checks as unknown as ProviderCheck[],
        durationMs: h.durationMs,
        checkedAt: h.checkedAt.toISOString(),
      })),
    };
  }
}

/** What the outbound policy will do for this URL, for logs. Never includes proxy credentials. */
function outboundInfo(url: string, fetchOptions: SafeFetchOptions): Record<string, unknown> {
  const env = { OUTBOUND_PROXY_URL: !!process.env.OUTBOUND_PROXY_URL, HTTPS_PROXY: !!process.env.HTTPS_PROXY, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? null };
  try {
    const settings = proxySettings();
    if (!settings) return { proxy: null, env };
    return {
      proxy: new URL(settings.uri).host,
      viaProxyForThisHost: proxyFor(new URL(url), fetchOptions) !== null,
      noProxy: settings.noProxy,
      allowedHosts: settings.allowedHosts,
      env,
    };
  } catch (err) {
    return { proxyConfigError: (err as Error).message, env };
  }
}

function overall(checks: ProviderCheck[]): HealthStatus {
  if (checks.some((c) => c.status === "fail")) return "UNHEALTHY";
  if (checks.some((c) => c.status === "warn")) return "DEGRADED";
  return "HEALTHY";
}

function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50);
}

/** Manual endpoints are validated with the same rules as discovered metadata. */
function manualMetadataRaw(input: Extract<IdentityProviderData, { type: "GENERIC_OIDC" }>): Record<string, unknown> {
  return {
    issuer: input.issuer,
    authorization_endpoint: input.authorizationEndpoint,
    token_endpoint: input.tokenEndpoint,
    jwks_uri: input.jwksUri,
    userinfo_endpoint: input.userinfoEndpoint || undefined,
    end_session_endpoint: input.endSessionEndpoint || undefined,
    response_types_supported: ["code"],
    id_token_signing_alg_values_supported: ["RS256"],
    code_challenge_methods_supported: input.usePkce ? ["S256"] : [],
  };
}

function rowMetadataRaw(o: { issuer: string; authorizationEndpoint: string; tokenEndpoint: string; jwksUri: string; userinfoEndpoint: string | null; endSessionEndpoint: string | null; usePkce: boolean }) {
  return {
    issuer: o.issuer,
    authorization_endpoint: o.authorizationEndpoint,
    token_endpoint: o.tokenEndpoint,
    jwks_uri: o.jwksUri,
    userinfo_endpoint: o.userinfoEndpoint ?? undefined,
    end_session_endpoint: o.endSessionEndpoint ?? undefined,
    response_types_supported: ["code"],
    id_token_signing_alg_values_supported: ["RS256"],
    code_challenge_methods_supported: o.usePkce ? ["S256"] : [],
  };
}

function detailSnapshot(d: IdentityProviderDetail) {
  return {
    name: d.name,
    type: d.type,
    description: d.description,
    tenant: d.tenant,
    status: d.status,
    loginButtonLabel: d.loginButtonLabel,
    displayOrder: d.displayOrder,
    trustEmail: d.trustEmail,
    userLookupEnabled: d.userLookupEnabled,
    passwordResetUrl: d.passwordResetUrl,
    changePasswordUrl: d.changePasswordUrl,
    claimMappings: d.claimMappings,
    clientId: d.oidc?.clientId,
    scopes: d.oidc?.scopes,
    metadata: d.oidc ? { issuer: d.oidc.issuer, authorizationEndpoint: d.oidc.authorizationEndpoint, tokenEndpoint: d.oidc.tokenEndpoint, jwksUri: d.oidc.jwksUri } : null,
  };
}
