// Read-only use cases for applications (≈ query handlers / a read service in .NET).
import type { ApplicationDetail, ApplicationSummary, OidcEndpoints, Paginated, SamlServiceProviderConfig } from "@thermis/shared";
import type { SamlBridgeSettings } from "../../domain/applications/saml.js";
import type { Application } from "../../domain/applications/application.js";
import { AppError } from "../../lib/errors.js";
import { toApplicationDetail, toApplicationSummary, toSamlServiceProviderConfig } from "./application.mapper.js";
import type { ApplicationListQuery, ApplicationRepository, OAuthClientRegistry, OidcEndpointsProvider } from "./ports.js";

export class ApplicationQueryService {
  constructor(
    private readonly repository: ApplicationRepository,
    private readonly clients: Pick<OAuthClientRegistry, "getClient">,
    private readonly oidc: OidcEndpointsProvider,
    private readonly samlBridge: SamlBridgeSettings | null = null,
  ) {}

  async list(query: ApplicationListQuery): Promise<Paginated<ApplicationSummary>> {
    const { total, rows } = await this.repository.list(query);
    return { page: query.page, pageSize: query.pageSize, total, items: rows.map(toApplicationSummary) };
  }

  /** Detail including the live Hydra configuration and its sync status. */
  async get(id: string): Promise<ApplicationDetail> {
    const app = await this.load(id);
    const live = app.oauthClient ? await this.clients.getClient(app.oauthClient.hydraClientId) : null;
    return toApplicationDetail(app, live, await this.oidc.endpoints(), this.samlBridge);
  }

  /** Active SAML applications, as the SAML bridge needs them (internal API). */
  async samlServiceProviders(): Promise<SamlServiceProviderConfig[]> {
    return (await this.repository.listActiveSamlServiceProviders()).map(toSamlServiceProviderConfig);
  }

  async history(id: string) {
    await this.load(id);
    const rows = await this.repository.findHistory(id);
    return rows.map((r) => ({
      id: r.id,
      version: r.version,
      changeSummary: r.changeSummary,
      changedByEmail: r.changedByEmail,
      createdAt: r.createdAt.toISOString(),
      snapshot: r.snapshot,
    }));
  }

  /** Audit trail and recent sign-in events of the application. */
  async activity(id: string) {
    const app = await this.load(id);
    const { audit, authentication } = await this.repository.findActivity(id, app.oauthClient?.hydraClientId ?? null);
    return {
      audit: audit.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
      authentication: authentication.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
    };
  }

  endpoints(): Promise<OidcEndpoints> {
    return this.oidc.endpoints();
  }

  /** Loads an application or throws 404. */
  async load(id: string): Promise<Application> {
    const app = await this.repository.findById(id);
    if (!app) throw AppError.notFound("Application");
    return app;
  }
}
