// Picks the right provider adapter and resolves (discovers or validates) a provider's metadata.
import type { DiscoveredMetadata, DiscoveryRequest } from "@thermis/shared";
import type { IdentityProvider } from "../../domain/identity-providers/identity-provider.js";
import { isManualInput, manualMetadataRaw, type OidcProviderData } from "../../domain/identity-providers/identity-provider.rules.js";
import {
  adapterFor,
  genericAdapter,
  type AdapterSettings,
  type ProviderAdapter,
} from "../../domain/identity-providers/provider-adapters.js";
import { AppError } from "../../lib/errors.js";
import type { OidcProviderProbe } from "./ports.js";

export class ProviderMetadataResolver {
  constructor(
    private readonly probe: OidcProviderProbe,
    private readonly settings: AdapterSettings,
  ) {}

  forDiscoveryRequest(req: DiscoveryRequest): ProviderAdapter {
    return adapterFor(req, this.settings);
  }

  /** Adapter for submitted (possibly unsaved) configuration. */
  forInput(input: OidcProviderData): ProviderAdapter {
    if (isManualInput(input)) {
      return genericAdapter(
        input.issuer ? `${input.issuer.replace(/\/$/, "")}/.well-known/openid-configuration` : "",
        input.issuer,
        this.settings,
      );
    }
    return adapterFor(input as DiscoveryRequest, this.settings);
  }

  /** Adapter for a stored provider. */
  forProvider(p: IdentityProvider): ProviderAdapter {
    if (p.entraId)
      return adapterFor(
        { type: "ENTRA_ID", tenantId: p.entraId.tenantId, tenancy: p.entraId.tenancy, cloudInstance: p.entraId.cloudInstance as never },
        this.settings,
      );
    if (p.azureB2c)
      return adapterFor(
        {
          type: "AZURE_AD_B2C",
          tenantName: p.azureB2c.tenantName,
          tenantId: p.azureB2c.tenantId,
          policy: p.azureB2c.policy,
          customDomain: p.azureB2c.customDomain ?? "",
        },
        this.settings,
      );
    if (p.externalId)
      return adapterFor(
        {
          type: "ENTRA_EXTERNAL_ID",
          tenantSubdomain: p.externalId.tenantSubdomain,
          tenantId: p.externalId.tenantId,
          customDomain: p.externalId.customDomain ?? "",
        },
        this.settings,
      );
    return genericAdapter(p.oidc?.discoveryUrl ?? "", p.oidc?.issuer ?? "", this.settings);
  }

  /** Discovery (validated) or manual endpoints (validated). Throws a validation error listing the failed checks. */
  async resolve(input: OidcProviderData): Promise<DiscoveredMetadata> {
    const adapter = this.forInput(input);
    const result = isManualInput(input) ? this.probe.validate(manualMetadataRaw(input), adapter) : await this.probe.discover(adapter);
    if (!result.metadata) {
      const failed = result.checks.filter((c) => c.status === "fail");
      throw AppError.validation(failed.map((c) => ({ path: `metadata.${c.id}`, message: `${c.label}: ${c.detail}` })));
    }
    if (isManualInput(input)) result.metadata.discoveryUrl = "";
    return result.metadata;
  }
}
