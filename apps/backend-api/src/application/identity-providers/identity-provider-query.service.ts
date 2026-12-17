// Read-only use cases for identity providers.
import type { ConfigHistoryDto, IdentityProviderDetail, IdentityProviderSummary } from "@thermis/shared";
import type { IdentityProvider } from "../../domain/identity-providers/identity-provider.js";
import { callbackUrl } from "../../domain/identity-providers/identity-provider.rules.js";
import { AppError } from "../../lib/errors.js";
import { toConfigHistoryDto } from "../common/ports.js";
import { toProviderDetail, toProviderSummary } from "./identity-provider.mapper.js";
import type { IdentityProviderOptions, IdentityProviderRepository } from "./ports.js";

export class IdentityProviderQueryService {
  constructor(
    private readonly repository: IdentityProviderRepository,
    private readonly options: Pick<IdentityProviderOptions, "authAppPublicUrl">,
  ) {}

  async list(): Promise<IdentityProviderSummary[]> {
    return (await this.repository.list()).map(toProviderSummary);
  }

  async get(id: string): Promise<IdentityProviderDetail> {
    return this.toDetail(await this.load(id));
  }

  async history(id: string): Promise<ConfigHistoryDto[]> {
    await this.load(id);
    return (await this.repository.findHistory(id)).map(toConfigHistoryDto);
  }

  callbackUrl(slug: string): string {
    return callbackUrl(this.options.authAppPublicUrl, slug);
  }

  toDetail(p: IdentityProvider): IdentityProviderDetail {
    return toProviderDetail(p, this.callbackUrl(p.slug));
  }

  /** Loads a provider or throws 404. */
  async load(id: string): Promise<IdentityProvider> {
    const p = await this.repository.findById(id);
    if (!p) throw AppError.notFound("Identity provider");
    return p;
  }
}
