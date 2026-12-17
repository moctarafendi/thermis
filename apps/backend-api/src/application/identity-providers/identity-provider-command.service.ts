// Write use cases for identity providers: create, update, delete.
import { randomUUID } from "node:crypto";
import type { DiscoveredMetadata, IdentityProviderData, IdentityProviderDetail } from "@thermis/shared";
import type { Logger } from "pino";
import type { Actor } from "../../context.js";
import {
  SECRET_REPLACED_CHANGE,
  assertCanCreate,
  assertCanDelete,
  assertCanUpdate,
  authMethodOf,
  configSnapshot,
  fallbackSlug,
  isSlugChange,
  slugCandidates,
  slugInUseError,
  slugify,
  settingsFromInput,
  settingsOf,
  summarizeProviderChanges,
} from "../../domain/identity-providers/identity-provider.rules.js";
import { AppError } from "../../lib/errors.js";
import { diff } from "../../security/redact.js";
import type { AuditTrail } from "../common/ports.js";
import type { IdentityProviderQueryService } from "./identity-provider-query.service.js";
import { toOidcColumns, toProviderColumns, toTypeConfig } from "./identity-provider.mapper.js";
import type { IdentityProviderRepository, IdentityProviderUnitOfWork, SecretChange, SecretVault } from "./ports.js";
import type { ProviderMetadataResolver } from "./provider-metadata.resolver.js";

/** Binds an encrypted client secret to its provider, so an envelope cannot be moved to another one. */
export const secretContext = (providerId: string) => `idp:${providerId}:client_secret`;

export class IdentityProviderCommandService {
  constructor(
    private readonly repository: IdentityProviderRepository,
    private readonly metadata: ProviderMetadataResolver,
    private readonly vault: SecretVault,
    private readonly auditTrail: AuditTrail,
    private readonly queries: IdentityProviderQueryService,
    private readonly logger: Pick<Logger, "info">,
  ) {}

  /** Creates a provider after validating its metadata. The client secret is stored encrypted. */
  async create(input: IdentityProviderData, actor: Actor): Promise<IdentityProviderDetail> {
    assertCanCreate(input, input.type === "LOCAL" && (await this.repository.localProviderExists()));
    const id = randomUUID();
    const slug = await this.uniqueSlug(input.slug ?? slugify(input.name));
    const metadata = input.type === "LOCAL" ? null : await this.metadata.resolve(input);
    await this.repository.inTransaction(async (uow) => {
      await uow.createProvider(id, slug, toProviderColumns(input));
      await this.writeConfiguration(uow, id, input, metadata, true);
      await uow.recordHistory(actor, id, configSnapshot(input, metadata), "Identity provider created");
      await uow.audit(actor, {
        action: "identity_provider.created",
        targetType: "identity_provider",
        targetId: id,
        targetName: input.name,
        details: { type: input.type, status: input.status, issuer: metadata?.issuer ?? null },
      });
    });
    return this.queries.get(id);
  }

  /** Updates a provider. Omitting the client secret keeps the stored one. */
  async update(id: string, input: IdentityProviderData, expectedVersion: number, actor: Actor): Promise<IdentityProviderDetail> {
    const existing = await this.queries.load(id);
    assertCanUpdate(existing, input, expectedVersion);
    if (isSlugChange(existing, input) && (await this.repository.slugExists(input.slug))) throw slugInUseError();
    if (input.status === "DISABLED" && existing.status !== "DISABLED") {
      const active = existing.applications.length;
      if (active) this.logger.info({ id, active }, "disabling a provider that is assigned to applications");
    }

    let metadata: DiscoveredMetadata | null = null;
    try {
      metadata = input.type === "LOCAL" ? null : await this.metadata.resolve(input);
    } catch (err) {
      await this.auditTrail.recordFailure(
        actor,
        { action: "identity_provider.updated", targetType: "identity_provider", targetId: id, targetName: existing.name },
        err,
      );
      throw err;
    }

    const before = settingsOf(existing);
    await this.repository.inTransaction(async (uow) => {
      const updated = await uow.updateProviderIfVersion(id, expectedVersion, {
        ...toProviderColumns(input),
        ...(input.slug ? { slug: input.slug } : {}),
      });
      if (!updated) throw AppError.versionConflict();
      await this.writeConfiguration(uow, id, input, metadata, false);
      const after = configSnapshot(input, metadata);
      const changes: { path: string; from: unknown; to: unknown }[] = diff(before, settingsFromInput(input, metadata, existing.slug));
      if ("clientSecret" in input && input.clientSecret) changes.push({ ...SECRET_REPLACED_CHANGE });
      await uow.recordHistory(actor, id, after, summarizeProviderChanges(changes));
      await uow.audit(actor, {
        action: "identity_provider.updated",
        targetType: "identity_provider",
        targetId: id,
        targetName: input.name,
        details: { changes },
      });
    });
    return this.queries.get(id);
  }

  async delete(id: string, actor: Actor): Promise<void> {
    const p = await this.queries.load(id);
    assertCanDelete(p, p.applications.length ? [] : await this.repository.findOwnedDomains(id, 5));
    await this.repository.inTransaction(async (uow) => {
      await uow.recordHistory(actor, id, { deleted: true, name: p.name, type: p.type }, "Identity provider deleted");
      await uow.deleteProvider(id);
      await uow.audit(actor, {
        action: "identity_provider.deleted",
        targetType: "identity_provider",
        targetId: id,
        targetName: p.name,
        details: { type: p.type },
      });
    });
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  /** Claim mappings, OIDC settings (with the encrypted secret) and Microsoft-specific settings. */
  private async writeConfiguration(
    uow: IdentityProviderUnitOfWork,
    id: string,
    input: IdentityProviderData,
    md: DiscoveredMetadata | null,
    isCreate: boolean,
  ) {
    await uow.replaceClaimMappings(id, input.claimMappings);
    if (input.type === "LOCAL" || !md) return;

    const envelope = input.clientSecret ? this.vault.encrypt(input.clientSecret, secretContext(id)) : undefined;
    const oidc = toOidcColumns(input, md);
    if (isCreate) {
      await uow.createOidcConfig(id, oidc, envelope ?? null);
    } else {
      const secret: SecretChange = envelope
        ? { kind: "set", envelope }
        : authMethodOf(input) === "none"
          ? { kind: "clear" }
          : { kind: "keep" };
      await uow.updateOidcConfig(id, oidc, secret);
    }
    const typeConfig = toTypeConfig(input);
    if (typeConfig) await uow.upsertTypeConfig(id, typeConfig);
  }

  private async uniqueSlug(base: string): Promise<string> {
    for (const candidate of slugCandidates(base)) {
      if (!(await this.repository.slugExists(candidate))) return candidate;
    }
    return fallbackSlug(base, randomUUID().slice(0, 8));
  }
}
