// "Discover" and "Test" use cases: reach the upstream provider and report what works.
import { randomUUID } from "node:crypto";
import type { DiscoveryRequest, IdentityProviderData, ProviderCheck, ProviderHealthResult } from "@thermis/shared";
import type { Logger } from "pino";
import type { Actor } from "../../context.js";
import {
  MANUAL_DISCOVERY_CHECK,
  authMethodOf,
  isManualInput,
  localStoreChecks,
  manualMetadataRaw,
  manualScopesCheck,
  overallHealth,
  storedMetadataRaw,
} from "../../domain/identity-providers/identity-provider.rules.js";
import type { ProviderAdapter } from "../../domain/identity-providers/provider-adapters.js";
import { AppError } from "../../lib/errors.js";
import { secretContext } from "./identity-provider-command.service.js";
import type { IdentityProviderQueryService } from "./identity-provider-query.service.js";
import type { DiscoveryResult, IdentityProviderRepository, OidcProviderProbe, SecretVault } from "./ports.js";
import type { ProviderMetadataResolver } from "./provider-metadata.resolver.js";

/** The relying-party settings a test runs with. */
interface RelyingParty {
  clientId: string;
  clientSecret: string | null;
  authMethod: string;
  scopes: string[];
  callbackUrl: string;
}

export class ProviderHealthService {
  constructor(
    private readonly repository: IdentityProviderRepository,
    private readonly metadata: ProviderMetadataResolver,
    private readonly probe: OidcProviderProbe,
    private readonly vault: SecretVault,
    private readonly queries: IdentityProviderQueryService,
    private readonly logger: Logger,
  ) {}

  /** Fetches and validates the discovery document for the "Discover" button. */
  async discover(req: DiscoveryRequest): Promise<DiscoveryResult & { authority: string; discoveryUrl: string }> {
    const adapter = this.metadata.forDiscoveryRequest(req);
    const result = await this.probe.discover(adapter);
    return { ...result, authority: adapter.authority, discoveryUrl: adapter.discoveryUrl };
  }

  /** Test an unsaved configuration. The submitted secret is used once and never stored. */
  async testDraft(input: IdentityProviderData): Promise<ProviderHealthResult> {
    if (input.type === "LOCAL") return this.testLocal();
    const adapter = this.metadata.forInput(input);
    return this.runChecks(adapter, isManualInput(input) ? manualMetadataRaw(input) : null, {
      clientId: input.clientId,
      clientSecret: input.clientSecret ?? null,
      authMethod: authMethodOf(input),
      scopes: input.scopes,
      callbackUrl: this.queries.callbackUrl(input.slug ?? "draft"),
    });
  }

  /** Tests a saved provider and stores the result as its current health. */
  async test(id: string, actor: Actor): Promise<ProviderHealthResult> {
    const p = await this.queries.load(id);
    let result: ProviderHealthResult;
    if (p.type === "LOCAL") {
      result = await this.testLocal();
    } else {
      if (!p.oidc) throw AppError.conflict("Provider has no OIDC configuration");
      const adapter = this.metadata.forProvider(p);
      const manual = p.type === "GENERIC_OIDC" && !p.oidc.discoveryUrl;
      result = await this.runChecks(adapter, manual ? storedMetadataRaw(p.oidc) : null, {
        clientId: p.oidc.clientId,
        clientSecret: p.oidc.clientSecretEnvelope ? this.vault.decrypt(p.oidc.clientSecretEnvelope, secretContext(p.id)) : null,
        authMethod: p.oidc.tokenEndpointAuthMethod,
        scopes: p.oidc.scopes,
        callbackUrl: this.queries.callbackUrl(p.slug),
      });
    }
    const saved = await this.repository.inTransaction((uow) => uow.recordHealthCheck(id, result, actor.email));
    return { ...result, id: saved.id, checkedAt: saved.checkedAt.toISOString() };
  }

  /**
   * Discovery (or validation of manual metadata), then TLS, JWKS, client credentials and scopes.
   * Every step is logged without secrets so a failed test can be diagnosed from the logs.
   */
  private async runChecks(adapter: ProviderAdapter, manualRaw: Record<string, unknown> | null, rp: RelyingParty): Promise<ProviderHealthResult> {
    const started = Date.now();
    // Everything logged here is safe to share: no client secret, no query strings; only whether a secret exists.
    const log = this.logger.child({ component: "provider-test", testId: randomUUID().slice(0, 8) });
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
        outbound: this.probe.describeOutbound(adapter.discoveryUrl, adapter.fetchOptions),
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
      const discovery = manualRaw ? this.probe.validate(manualRaw, adapter, [{ ...MANUAL_DISCOVERY_CHECK }]) : await this.probe.discover(adapter);
      for (const c of discovery.checks) note(c, Date.now() - t0);
      checks.push(...discovery.checks);
      const md = discovery.metadata;
      if (md) {
        const opts = adapter.fetchOptions;
        const [tls, jwks, creds] = await Promise.all([
          timed(this.probe.checkTls(md.issuer.startsWith("https:") ? md.tokenEndpoint : md.issuer, opts)),
          timed(this.probe.checkJwks(md.jwksUri, opts)),
          timed(this.probe.checkClientCredentials(md.tokenEndpoint, rp.clientId, rp.clientSecret, rp.authMethod, rp.callbackUrl, opts)),
        ]);
        const scopes = manualRaw ? manualScopesCheck(rp.scopes) : this.probe.checkScopes(rp.scopes, md.scopesSupported);
        note(scopes, 0);
        checks.push(tls, jwks, creds, scopes);
      } else {
        log.warn({ reason: "discovery produced no usable metadata; the remaining checks were skipped" }, "provider test stopped early");
      }
      const status = overallHealth(checks);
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
    const { active, locked } = await this.repository.countLocalAccounts(new Date());
    const checks = localStoreChecks(active, locked);
    return { status: overallHealth(checks), checks, durationMs: Date.now() - started, checkedAt: new Date().toISOString() };
  }
}
